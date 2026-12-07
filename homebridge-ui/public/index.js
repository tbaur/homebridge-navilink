/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * Custom configuration UI. Signs in to NaviLink, lists the appliances on the
 * account and writes them into the plugin configuration, so a user never has
 * to find a MAC address or work out which channel a cascade uses.
 *
 * Appliance names and models arrive from the cloud and are therefore
 * untrusted. Every value from the cloud is inserted with textContent or as a
 * form value, never as HTML, which is why this file builds nodes instead of
 * assembling markup from strings.
 *
 * The password is the reason several things here are deliberate. It is held
 * in a form field and sent with the sign-in request; it is written into the
 * plugin configuration, because the plugin has to sign in again after a
 * restart and Navien offers no other credential; and it is never put into a
 * toast, a summary line or a data attribute, because those are what end up
 * in the screenshots attached to bug reports.
 *
 * A separate file rather than an inline script so that the linter and the
 * tests can reach it: it is shipped to users and it writes their
 * configuration.
 */
(() => {
  'use strict'

  const PLATFORM = 'NaviLink'

  /** Default status interval, matching DEFAULT_STATUS_INTERVAL_SEC in settings.ts. */
  const DEFAULT_INTERVAL_SEC = 120

  /**
   * The name written when a card's name is left blank.
   *
   * Never the id: the id starts with the gateway MAC, and the name is what
   * HomeKit shows on every tile and what the plugin writes into its log.
   * Matches the fallback the plugin uses for an unnamed appliance.
   */
  const DEFAULT_NAME = 'NaviLink'

  /** Every appliance known to the page, keyed by its stable identity. */
  const devices = new Map()

  /**
   * The accessories a card offers, in the order they appear.
   *
   * `requires` names the capability the appliance must report. An accessory
   * with no requirement is one every appliance can support.
   */
  const ACCESSORIES = [
    { key: 'dhw', label: 'Hot water thermostat', requires: 'dhw' },
    { key: 'heating', label: 'Heating thermostat', requires: 'heating' },
    { key: 'power', label: 'Power switch' },
    { key: 'recirculation', label: 'HotButton recirculation switch', requires: 'recirculation' },
    // Shown only for the family the schedule write has been tested on, and
    // enabled where recirculation is a pump the heater runs itself
    // (`onDemandUse: 3`), Internal or External: not None or HotButton. The
    // heater's Always, Intelligent and Weekly settings cannot be told apart
    // from the cloud, and the NaviLink app shows its toggle in all three.
    {
      key: 'recirculationSchedule',
      label: 'Recirculation schedule switch: on follows the weekly schedule, off recirculates always',
      requires: 'recirculationSchedule',
      families: ['NPE2'],
    },
    { key: 'fault', label: 'Fault sensor' },
    { key: 'dhwSensors', label: 'Hot water temperature sensors (in, out)' },
    {
      key: 'heatingSensors',
      label: 'Heating temperature sensors (flow, return)',
      requires: 'heatingSensors',
    },
    { key: 'outdoorSensor', label: 'Outdoor temperature', requires: 'outdoorSensor' },
  ]

  /**
   * Tiles an option produces, where that is more than one. Each sensor pair
   * is one tick and two tiles, and a summary that counted ticks would
   * understate the result.
   */
  const TILES = { dhwSensors: 2, heatingSensors: 2 }

  /**
   * The key that switched all four probes before the pairs were separate.
   *
   * Read for a pair whose own key is absent, as the plugin does, and never
   * written back: the first push after the page opens replaces it with the
   * two keys that say the same thing.
   */
  const LEGACY_SENSORS = 'temperatureSensors'

  /** Why an accessory is unavailable, shown on the disabled checkbox. */
  const UNAVAILABLE = {
    dhw: 'this appliance does not heat domestic hot water',
    heating: 'this appliance has no space-heating loop',
    heatingSensors: 'this appliance has no space-heating loop',
    recirculation: 'this appliance does not report HotButton recirculation',
    recirculationSchedule: 'recirculation is set to None or HotButton on the heater',
    outdoorSensor: 'no outdoor sensor is fitted',
  }

  let platformConfig = { platform: PLATFORM, name: PLATFORM, devices: [], options: {} }
  let schemaFormVisible = false

  const byId = (id) => document.getElementById(id)
  const devicesEl = byId('devices')

  /** True while `updatePluginConfig` is outstanding. */
  let pushing = false

  /** True when the form changed while a push was outstanding. */
  let pushAgain = false

  /**
   * The channel inside an id such as `a1b2c3d4e5f6:2`.
   *
   * The plugin takes the channel from the id and ignores a `channel` field
   * that disagrees, so the page does the same. Otherwise a hand-written entry
   * with no `channel` would be saved as channel 1 and warned about on every
   * start.
   */
  function channelFromId(id) {
    const match = /:(\d+)$/.exec(id)
    const channel = match ? Number(match[1]) : Number.NaN
    return Number.isInteger(channel) && channel >= 1 ? channel : undefined
  }

  /** Build an element. Text is always set as text, never parsed as HTML. */
  function el(tag, attributes = {}, text) {
    const node = document.createElement(tag)
    for (const [key, value] of Object.entries(attributes)) {
      if (value === undefined || value === false) {
        continue
      }
      if (key === 'class') {
        node.className = value
      } else if (key === 'dataset') {
        Object.assign(node.dataset, value)
      } else {
        node.setAttribute(key, value === true ? '' : String(value))
      }
    }
    if (text !== undefined) {
      node.textContent = text
    }
    return node
  }

  function describeError(error) {
    let text
    if (error && typeof error === 'object') {
      if (error.error) {
        text = String(error.error)
      } else if (error.message) {
        text = String(error.message)
      }
    }
    if (text === undefined) {
      text = String(error)
    }
    // A toast ends up in screenshots. The typed password must not.
    const password = byId('password').value
    if (typeof password === 'string' && password.length > 0) {
      text = text.split(password).join('[redacted]')
    }
    return text
  }

  // --- Configuration ------------------------------------------------------

  async function loadConfig() {
    const blocks = await homebridge.getPluginConfig()
    const existing = Array.isArray(blocks) && blocks.length > 0 ? blocks[0] : undefined
    platformConfig = Object.assign({ platform: PLATFORM, name: PLATFORM }, existing)
    platformConfig.platform = PLATFORM
    if (!Array.isArray(platformConfig.devices)) {
      platformConfig.devices = []
    }
    // Copied rather than aliased: `getPluginConfig` hands back the live
    // objects, and editing a control must not change them. The page pushes a
    // fresh copy into Homebridge; the footer Save is what writes it to disk.
    platformConfig.options = typeof platformConfig.options === 'object' && platformConfig.options !== null
      ? Object.assign({}, platformConfig.options)
      : {}

    byId('email').value = typeof platformConfig.email === 'string' ? platformConfig.email : ''
    byId('password').value = typeof platformConfig.password === 'string' ? platformConfig.password : ''
    loadPlatformOptions()

    // Configured appliances are shown before any sign-in, so a user can adjust
    // an existing setup without handing over a password again.
    for (const device of platformConfig.devices) {
      if (!device || typeof device.id !== 'string') {
        continue
      }
      const legacySensors = device[LEGACY_SENSORS]
      const dhwSensors = (device.dhwSensors ?? legacySensors) === true
      const heatingSensors = (device.heatingSensors ?? legacySensors) === true
      devices.set(device.id, {
        id: device.id,
        name: typeof device.name === 'string' ? device.name : '',
        channel: channelFromId(device.id) ?? (Number(device.channel) || 1),
        family: '',
        model: '',
        firmware: '',
        // Until a sign-in describes the appliance, only offer hardware the
        // saved configuration already has. Recirculation and an outdoor probe
        // are fitted or they are not; turning them on here without asking the
        // gateway would invent a tile that cannot work. Sign in again after
        // new hardware is commissioned.
        capabilities: {
          dhw: device.dhw !== false,
          heating: device.heating === true,
          recirculation: device.recirculation === true,
          recirculationSchedule: device.recirculationSchedule === true,
          // Offered until a sign-in says this is a water heater. These are
          // read-only tiles that report No Response on their own when there is
          // nothing behind them, and the page cannot know before it asks.
          heatingSensors: true,
          outdoorSensor: device.outdoorSensor === true,
        },
        known: false,
        online: undefined,
        missing: false,
        selected: true,
        dhw: device.dhw !== false,
        heating: device.heating === true,
        power: device.power === true,
        recirculation: device.recirculation === true,
        recirculationSchedule: device.recirculationSchedule === true,
        fault: device.fault === true,
        dhwSensors,
        heatingSensors,
        outdoorSensor: device.outdoorSensor === true,
        // Kept so that a later push preserves settings this page does not
        // model. Without it, opening this page and saving would discard them.
        saved: device,
      })
    }
  }

  function mergeDiscovered(found) {
    for (const device of found) {
      const existing = devices.get(device.id)
      if (existing !== undefined) {
        // The cloud is authoritative about what an appliance is and what it
        // is fitted with, never about what the user called it or which
        // accessories they chose. The name is left alone whatever the cloud
        // now says: it is the name Siri answers to and the name every
        // automation refers to, and a rename in the NaviLink app must not
        // reach in and break those.
        existing.channel = device.channel
        existing.family = device.family
        existing.model = device.model
        existing.firmware = device.firmware
        existing.online = device.online !== false
        existing.missing = false
        if (device.described !== false) {
          applyDescribedCapabilities(existing, device)
        }
        continue
      }
      devices.set(device.id, Object.assign({
        id: device.id,
        name: device.name,
        channel: device.channel,
        family: device.family,
        model: device.model,
        firmware: device.firmware,
        capabilities: device.capabilities,
        known: device.described !== false,
        online: device.online !== false,
        missing: false,
        selected: true,
        saved: undefined,
      }, device.suggested))
    }
  }

  /** Apply live capabilities without greying a card that never described itself. */
  function applyDescribedCapabilities(existing, device) {
    existing.capabilities = device.capabilities
    existing.known = true
    for (const accessory of ACCESSORIES) {
      if (accessory.requires && device.capabilities[accessory.requires] !== true) {
        existing[accessory.key] = false
      }
    }
  }

  function toDevices() {
    const list = []
    for (const device of devices.values()) {
      if (!device.selected) {
        continue
      }
      const entry = Object.assign({}, device.saved, {
        id: device.id,
        name: device.name.trim() || DEFAULT_NAME,
        channel: device.channel,
      })
      // Both pairs are written below, so the old key would only be a second
      // answer to a question the entry already answers.
      delete entry[LEGACY_SENSORS]
      for (const accessory of ACCESSORIES) {
        if (accessory.families && !familyAllows(accessory, device)) {
          // A row this card does not show. The configuration gets no key the
          // user was never offered; one it already has is turned off.
          if (accessory.key in entry) {
            entry[accessory.key] = false
          }
          continue
        }
        const available = !accessory.requires || device.capabilities[accessory.requires] === true
        entry[accessory.key] = device[accessory.key] === true && available
      }
      list.push(entry)
    }
    return list
  }

  function loadPlatformOptions() {
    const interval = Number(platformConfig.options.statusIntervalSec) || DEFAULT_INTERVAL_SEC
    const select = byId('interval')
    // A hand-edited interval that is not one of the offered values is kept
    // rather than snapped to the nearest option, which would silently rewrite
    // a deliberate choice made in the advanced editor.
    if (!Array.from(select.options).some((option) => Number(option.value) === interval)) {
      select.append(el('option', { value: String(interval) }, `Every ${interval} seconds`))
    }
    select.value = String(interval)
    byId('read-only').checked = platformConfig.options.readOnly === true
    byId('allow-power-off').checked = platformConfig.options.allowPowerOff === true
    byId('accessory-prefix').value = typeof platformConfig.options.accessoryPrefix === 'string'
      ? platformConfig.options.accessoryPrefix
      : ''
    const diagnostics = Number(platformConfig.options.diagnosticsInterval) || 0
    byId('diagnostics-interval').value = String(diagnostics)
    syncDiagnosticsLabel()
    byId('structured-logs').checked = platformConfig.options.structuredLogs === true
    byId('pagerduty-signals').checked = platformConfig.options.pagerdutySignals === true
  }

  /** Keep the slider's number in step with the thumb. 0 is Off. */
  function syncDiagnosticsLabel() {
    const seconds = Number(byId('diagnostics-interval').value) || 0
    byId('diagnostics-interval-value').textContent = seconds === 0 ? 'Off' : String(seconds)
  }

  /**
   * Fold the whole-install settings back into the configuration.
   *
   * Defaults are removed rather than written, so the saved file says what the
   * user chose and not what the plugin would have done anyway. That matters
   * most for `allowPowerOff`: an explicit `false` and an absent key behave
   * identically, and the absent one cannot be mistaken for a decision.
   */
  function applyPlatformOptions() {
    const interval = Number(byId('interval').value) || DEFAULT_INTERVAL_SEC
    if (interval === DEFAULT_INTERVAL_SEC) {
      delete platformConfig.options.statusIntervalSec
    } else {
      platformConfig.options.statusIntervalSec = interval
    }
    setFlag('readOnly', byId('read-only').checked === true)
    setFlag('allowPowerOff', byId('allow-power-off').checked === true)
    const prefix = byId('accessory-prefix').value.trim()
    if (prefix.length === 0) {
      delete platformConfig.options.accessoryPrefix
    } else {
      platformConfig.options.accessoryPrefix = prefix
    }
    const diagnostics = Number(byId('diagnostics-interval').value) || 0
    if (diagnostics === 0) {
      delete platformConfig.options.diagnosticsInterval
    } else {
      platformConfig.options.diagnosticsInterval = diagnostics
    }
    setFlag('structuredLogs', byId('structured-logs').checked === true)
    setFlag('pagerdutySignals', byId('pagerduty-signals').checked === true)

    const email = byId('email').value.trim()
    const password = byId('password').value.trim()
    if (email.length > 0) {
      platformConfig.email = email
    } else {
      delete platformConfig.email
    }
    if (password.length > 0) {
      platformConfig.password = password
    } else {
      delete platformConfig.password
    }
  }

  function setFlag(key, enabled) {
    if (enabled) {
      platformConfig.options[key] = true
    } else {
      delete platformConfig.options[key]
    }
  }

  /**
   * Copy the form into Homebridge's in-memory plugin config.
   *
   * The purple footer Save writes that copy to disk. This page does not save
   * on its own: a second Save is easy to miss, and `savePluginConfig` is the
   * same action as that footer button.
   *
   * One push at a time. Typing calls this on every keystroke, and a slow
   * Homebridge would otherwise have a queue of them in flight. A change made
   * while one is outstanding is pushed as soon as it settles, so the latest
   * form is never left unpushed. The push is not delayed: a debounce would
   * lose the last keystroke to a Save pressed inside its window.
   */
  async function pushConfig() {
    if (pushing) {
      pushAgain = true
      return
    }
    pushing = true
    try {
      do {
        pushAgain = false
        platformConfig.devices = toDevices()
        applyPlatformOptions()
        try {
          await homebridge.updatePluginConfig([platformConfig])
        } catch (error) {
          homebridge.toast.error(describeError(error), 'Could not update the configuration')
        }
      } while (pushAgain)
    } finally {
      pushing = false
    }
  }

  function changed() {
    refreshSummary()
    void pushConfig()
  }

  function renderChanged() {
    render()
    void pushConfig()
  }

  // --- Rendering ----------------------------------------------------------

  function checkbox(label, checked, disabled, onChange) {
    const wrapper = el('div', { class: `nl-check${disabled === true ? ' is-unavailable' : ''}` })
    const id = `opt-${Math.random().toString(36).slice(2)}`
    const input = el('input', { type: 'checkbox', id })
    input.checked = checked
    input.disabled = disabled === true
    input.addEventListener('change', () => {
      onChange(input.checked)
      changed()
    })
    wrapper.append(input, el('label', { for: id }, label))
    return wrapper
  }

  function renderDevice(device) {
    const card = el('div', { class: `nl-card${device.selected ? ' is-selected' : ''}` })
    const head = el('div', { class: 'nl-card-head' })

    const include = el('input', { type: 'checkbox', class: 'mr-1' })
    include.checked = device.selected
    include.setAttribute('aria-label', 'Expose this appliance in HomeKit')
    include.addEventListener('change', () => {
      device.selected = include.checked
      renderChanged()
    })

    const title = el('div', { class: 'nl-card-title' })
    const nameInput = el('input', { type: 'text', class: 'form-control form-control-sm', maxlength: '64' })
    nameInput.value = device.name
    nameInput.addEventListener('input', () => {
      device.name = nameInput.value
      changed()
    })
    title.append(nameInput)
    head.append(include, title)

    if (device.channel > 1) {
      head.append(el('span', { class: 'nl-badge' }, `channel ${device.channel}`))
    }
    if (device.missing === true) {
      head.append(el('span', { class: 'nl-badge warn' }, 'not found'))
    } else if (device.online === false) {
      head.append(el('span', { class: 'nl-badge warn' }, 'offline'))
    }
    if (!device.known) {
      head.append(el('span', { class: 'nl-badge' }, 'from configuration'))
    }
    card.append(head)

    const meta = el('div', { class: 'nl-meta' })
    if (device.online === false && device.missing !== true) {
      meta.textContent = 'The cloud says this gateway is offline.'
    } else if (device.known) {
      meta.textContent = [device.model, device.firmware ? `firmware ${device.firmware}` : '']
        .filter(Boolean).join(' · ')
    } else {
      meta.textContent = 'Sign in to confirm what this appliance supports.'
    }
    card.append(meta)

    const options = el('div', { class: 'nl-options' })
    for (const accessory of ACCESSORIES) {
      if (accessory.families && !familyAllows(accessory, device)) {
        // Not greyed out but absent: no setting on this appliance would make
        // it work, and a greyed row's reason would not be true of it.
        continue
      }
      const available = !accessory.requires || device.capabilities[accessory.requires] === true
      const label = available
        ? accessory.label
        : `${accessory.label} (${UNAVAILABLE[accessory.requires]})`
      options.append(checkbox(
        label,
        device[accessory.key] === true && available,
        !available,
        (value) => { device[accessory.key] = value },
      ))
    }
    card.append(options)
    return card
  }

  /**
   * Whether a row limited to some families belongs on this card.
   *
   * After a sign-in, by the family the appliance reported. Before one the
   * family is not known, but a row the saved configuration has on could only
   * have been ticked on a family it belongs to, so it is shown, ticked, like
   * the other hardware rows. Any other appliance leaves the row out until a
   * sign-in says what it is. The saved value decides, not the tick on the
   * page, so unticking the row does not make it vanish at the next redraw.
   */
  function familyAllows(accessory, device) {
    if (device.known) {
      return accessory.families.includes(device.family)
    }
    return device.saved !== undefined && device.saved[accessory.key] === true
  }

  function refreshSummary() {
    const list = toDevices()
    let tiles = 0
    for (const entry of list) {
      for (const accessory of ACCESSORIES) {
        if (entry[accessory.key] !== true) {
          continue
        }
        tiles += TILES[accessory.key] ?? 1
      }
    }
    byId('summary').textContent = list.length === 0
      ? 'Nothing selected.'
      : `${list.length} appliance(s), ${tiles} HomeKit accessory(s).`
  }

  function render() {
    devicesEl.textContent = ''
    if (devices.size === 0) {
      devicesEl.append(el(
        'div',
        { class: 'nl-empty' },
        'No appliances yet. Sign in above to list what is on your account.',
      ))
    } else {
      const sorted = [...devices.values()].sort((left, right) => (
        left.id.localeCompare(right.id)
      ))
      for (const device of sorted) {
        devicesEl.append(renderDevice(device))
      }
    }
    refreshSummary()
  }

  // --- Actions ------------------------------------------------------------

  async function discover() {
    const email = byId('email').value.trim()
    const password = byId('password').value.trim()
    if (email.length === 0 || password.length === 0) {
      homebridge.toast.error('Enter your NaviLink email address and password.', 'Cannot sign in')
      return
    }
    homebridge.showSpinner()
    // The overlay can sit in the middle of a long list. The toast is drawn on
    // the Config UI chrome, so it stays visible.
    homebridge.toast.info('Signing in to NaviLink…', 'Please wait')
    try {
      const response = await homebridge.request('/discover', { email, password })
      const found = Array.isArray(response && response.devices) ? response.devices : []
      // Anything previously configured but missing now is flagged rather than
      // removed: an appliance that is merely offline should not disappear from
      // a configuration the user already built.
      for (const device of devices.values()) {
        if (!found.some((entry) => entry.id === device.id)) {
          device.missing = true
          device.online = false
        }
      }
      mergeDiscovered(found)
      renderChanged()
      if (found.length === 0) {
        homebridge.toast.warning(
          'The account signed in, but no appliance answered. Check that the gateway is '
          + 'powered and shows as connected in the NaviLink app.',
          'Nothing found',
        )
      } else {
        homebridge.toast.success(`Found ${found.length} appliance(s).`, 'Signed in')
      }
    } catch (error) {
      homebridge.toast.error(describeError(error), 'Sign-in failed')
    } finally {
      homebridge.hideSpinner()
    }
  }

  byId('discover').addEventListener('click', () => void discover())
  byId('email').addEventListener('input', () => changed())
  byId('password').addEventListener('input', () => changed())
  byId('interval').addEventListener('change', () => changed())
  byId('accessory-prefix').addEventListener('input', () => changed())
  byId('read-only').addEventListener('change', () => changed())
  byId('allow-power-off').addEventListener('change', () => changed())
  byId('diagnostics-interval').addEventListener('input', () => {
    syncDiagnosticsLabel()
    changed()
  })
  byId('diagnostics-interval').addEventListener('change', () => {
    syncDiagnosticsLabel()
    changed()
  })
  byId('structured-logs').addEventListener('change', () => changed())
  byId('pagerduty-signals').addEventListener('change', () => changed())
  byId('toggle-json').addEventListener('click', () => {
    schemaFormVisible = !schemaFormVisible
    if (schemaFormVisible) {
      homebridge.showSchemaForm()
    } else {
      homebridge.hideSchemaForm()
    }
  })

  // The schema form is hidden by default: this page is the primary way to
  // configure the plugin, and showing both at once invites edits in one that
  // the other silently overwrites.
  homebridge.hideSchemaForm()

  loadConfig()
    .then(() => {
      render()
      return pushConfig()
    })
    .catch((error) => {
      homebridge.toast.error(describeError(error), 'Could not read the configuration')
      render()
    })
})()
