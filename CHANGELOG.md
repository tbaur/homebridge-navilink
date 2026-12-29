# Changelog

## [1.3.3](https://github.com/tbaur/homebridge-navilink/compare/v1.3.2...v1.3.3) (2026-12-29)


### Miscellaneous Chores

* release 1.3.3 ([#100](https://github.com/tbaur/homebridge-navilink/issues/100)) ([508631b](https://github.com/tbaur/homebridge-navilink/commit/508631ba3bf108641084f0c537d8e3601a1fa305))

## [1.3.2](https://github.com/tbaur/homebridge-navilink/compare/v1.3.1...v1.3.2) (2026-12-29)


### Bug Fixes

* keep asking an appliance what it is until it answers ([2cecd04](https://github.com/tbaur/homebridge-navilink/commit/2cecd04a0c91d9eb6d3e59ce2a7744e597425470))
* keep tiles when one device entry cannot be read ([2cecd04](https://github.com/tbaur/homebridge-navilink/commit/2cecd04a0c91d9eb6d3e59ce2a7744e597425470))
* mask the gateway address in two configuration warnings ([2cecd04](https://github.com/tbaur/homebridge-navilink/commit/2cecd04a0c91d9eb6d3e59ce2a7744e597425470))
* show an error in the Home app when a command fails or is refused ([#97](https://github.com/tbaur/homebridge-navilink/issues/97)) ([2cecd04](https://github.com/tbaur/homebridge-navilink/commit/2cecd04a0c91d9eb6d3e59ce2a7744e597425470))

## [1.3.1](https://github.com/tbaur/homebridge-navilink/compare/v1.3.0...v1.3.1) (2026-12-20)


### Bug Fixes

* keep lint and test tools away from the published package ([e29455a](https://github.com/tbaur/homebridge-navilink/commit/e29455a61332b28c1c377a2f4d61f9db82712488))

## [1.3.0](https://github.com/tbaur/homebridge-navilink/compare/v1.2.6...v1.3.0) (2026-12-07)


### Features

* add a recirculation schedule switch ([#81](https://github.com/tbaur/homebridge-navilink/issues/81)) ([47565b2](https://github.com/tbaur/homebridge-navilink/commit/47565b2a8bc0869291d8a6d6a69fd2872d876225))


### Bug Fixes

* confirm app changes and recover from dropped optional subscriptions ([#86](https://github.com/tbaur/homebridge-navilink/issues/86)) ([5faa3eb](https://github.com/tbaur/homebridge-navilink/commit/5faa3eba599af5e91301eb13722302e6ca5db269))
* keep the schedule switch from racing other commands and app edits ([#85](https://github.com/tbaur/homebridge-navilink/issues/85)) ([20aa6d9](https://github.com/tbaur/homebridge-navilink/commit/20aa6d9b5f4e8eb06606d4c4647bf3c46e93efc0))
* label the recirculation switch as the HotButton switch ([#79](https://github.com/tbaur/homebridge-navilink/issues/79)) ([4d00cdc](https://github.com/tbaur/homebridge-navilink/commit/4d00cdcc887954bf80259f91b1030ddcfa28b248))
* refresh promptly after a change made in the NaviLink app ([#80](https://github.com/tbaur/homebridge-navilink/issues/80)) ([9a0a368](https://github.com/tbaur/homebridge-navilink/commit/9a0a3680fedce3aaf3bb1f68dc91d843c4098547))
* trust less of what other clients put on the account's topics ([#87](https://github.com/tbaur/homebridge-navilink/issues/87)) ([e0a478b](https://github.com/tbaur/homebridge-navilink/commit/e0a478b39ac1d435a744d4d609ffa7433c9e7347))

## [1.2.6](https://github.com/tbaur/homebridge-navilink/compare/v1.2.5...v1.2.6) (2026-12-06)


### Bug Fixes

* retry PagerDuty signal writes that fail ([#82](https://github.com/tbaur/homebridge-navilink/issues/82)) ([3a5406a](https://github.com/tbaur/homebridge-navilink/commit/3a5406a81cffe1cad9c6e649a1caca1db8716221))

## [1.2.5](https://github.com/tbaur/homebridge-navilink/compare/v1.2.4...v1.2.5) (2026-12-06)


### Bug Fixes

* show real water temperatures instead of 32 °F or No Response ([#77](https://github.com/tbaur/homebridge-navilink/issues/77)) ([95e07ea](https://github.com/tbaur/homebridge-navilink/commit/95e07ea5af81d3f002ff98fe369e249795e0eb0e))

## [1.2.4](https://github.com/tbaur/homebridge-navilink/compare/v1.2.3...v1.2.4) (2026-12-06)


### Bug Fixes

* stop the thermostat mode flicking back after an Off or Heat press ([#75](https://github.com/tbaur/homebridge-navilink/issues/75)) ([d98e07c](https://github.com/tbaur/homebridge-navilink/commit/d98e07c562b8a668c4699ce018a4f49fa9b9faac))

## [1.2.3](https://github.com/tbaur/homebridge-navilink/compare/v1.2.2...v1.2.3) (2026-12-06)


### Bug Fixes

* stop the power switch flicking back after a press ([#73](https://github.com/tbaur/homebridge-navilink/issues/73)) ([a7eeb12](https://github.com/tbaur/homebridge-navilink/commit/a7eeb12da33c1209e7fc145ef62f478c2c6bed3e))

## [1.2.2](https://github.com/tbaur/homebridge-navilink/compare/v1.2.1...v1.2.2) (2026-12-06)


### Bug Fixes

* keep hot water readings through a frame without one ([#72](https://github.com/tbaur/homebridge-navilink/issues/72)) ([86f96a3](https://github.com/tbaur/homebridge-navilink/commit/86f96a35430e65440052a8eb16ac3ba0a36bf688))
* stop the recirculation switch flicking off after a press ([#70](https://github.com/tbaur/homebridge-navilink/issues/70)) ([6dfdd6a](https://github.com/tbaur/homebridge-navilink/commit/6dfdd6ab4c79f1b7e3046432831d9ec309a74e64))

## [1.2.1](https://github.com/tbaur/homebridge-navilink/compare/v1.2.0...v1.2.1) (2026-12-06)


### Bug Fixes

* show the last reading after a restart instead of 32 °F ([#67](https://github.com/tbaur/homebridge-navilink/issues/67)) ([736e578](https://github.com/tbaur/homebridge-navilink/commit/736e578a9903fe228657142e4928765bd051efdb))

## [1.2.0](https://github.com/tbaur/homebridge-navilink/compare/v1.1.4...v1.2.0) (2026-12-05)


### Features

* choose hot water and heating temperature sensors separately ([#66](https://github.com/tbaur/homebridge-navilink/issues/66)) ([9d47352](https://github.com/tbaur/homebridge-navilink/commit/9d473527698b9e99bcd254d76775470ae6b77dd0))


### Bug Fixes

* bump @homebridge/plugin-ui-utils from 2.3.0 to 2.3.1 ([#60](https://github.com/tbaur/homebridge-navilink/issues/60)) ([d6acd2f](https://github.com/tbaur/homebridge-navilink/commit/d6acd2fc4fa7de609cd8f9e9e5f41b52d53ec9af))
* keep heating flow and return for appliances not in the family table ([#65](https://github.com/tbaur/homebridge-navilink/issues/65)) ([b8a302b](https://github.com/tbaur/homebridge-navilink/commit/b8a302bd3048a63b9eb32d6dccc7245060e1a0ac))
* stop showing heating flow and return on water heaters ([#61](https://github.com/tbaur/homebridge-navilink/issues/61)) ([ad9de05](https://github.com/tbaur/homebridge-navilink/commit/ad9de054ccc427b49492a7679121a50b7bb08685))

## [1.1.4](https://github.com/tbaur/homebridge-navilink/compare/v1.1.3...v1.1.4) (2026-11-28)


### Bug Fixes

* stop retrying a NaviLink sign-in that rejected the password ([#55](https://github.com/tbaur/homebridge-navilink/issues/55)) ([8c30113](https://github.com/tbaur/homebridge-navilink/commit/8c30113b268f93d064fbfbf38b9266fcb725c28c))

## [1.1.3](https://github.com/tbaur/homebridge-navilink/compare/v1.1.2...v1.1.3) (2026-11-28)


### Bug Fixes

* harden the cloud session, thermostats and settings page ([#52](https://github.com/tbaur/homebridge-navilink/issues/52)) ([2e85505](https://github.com/tbaur/homebridge-navilink/commit/2e85505f3bc061954bb1423fb961d88451e80294))

## [1.1.2](https://github.com/tbaur/homebridge-navilink/compare/v1.1.1...v1.1.2) (2026-11-27)


### Bug Fixes

* bump @homebridge/plugin-ui-utils from 2.2.6 to 2.3.0 ([#49](https://github.com/tbaur/homebridge-navilink/issues/49)) ([6375875](https://github.com/tbaur/homebridge-navilink/commit/6375875062e8b7091e0ee48a2a61bdc89283fa22))

## [1.1.1](https://github.com/tbaur/homebridge-navilink/compare/v1.1.0...v1.1.1) (2026-10-25)


### Bug Fixes

* name PagerDuty fault signals from the appliance ([2ee282f](https://github.com/tbaur/homebridge-navilink/commit/2ee282f38a62c1dc60d31f819c7342b37f0fa819))

## [1.1.0](https://github.com/tbaur/homebridge-navilink/compare/v1.0.4...v1.1.0) (2026-10-25)


### Features

* page appliance faults and a rejected sign-in ([#37](https://github.com/tbaur/homebridge-navilink/issues/37)) ([d517887](https://github.com/tbaur/homebridge-navilink/commit/d517887c223665cfadfb0916d4e10da051fb1b2c))

## [1.0.4](https://github.com/tbaur/homebridge-navilink/compare/v1.0.3...v1.0.4) (2026-10-18)


### Bug Fixes

* rename cached accessories through updateDisplayName ([#32](https://github.com/tbaur/homebridge-navilink/issues/32)) ([c03764b](https://github.com/tbaur/homebridge-navilink/commit/c03764ba55e2e0fa794ec0607a47d6355e719234))

## [1.0.3](https://github.com/tbaur/homebridge-navilink/compare/v1.0.2...v1.0.3) (2026-09-20)


### Bug Fixes

* fail fast REST sign-in during a sustained cloud outage ([#20](https://github.com/tbaur/homebridge-navilink/issues/20)) ([41f0a39](https://github.com/tbaur/homebridge-navilink/commit/41f0a3963d9333850144d243945b83b6d6ac725c))

## [1.0.2](https://github.com/tbaur/homebridge-navilink/compare/v1.0.1...v1.0.2) (2026-09-20)


### Bug Fixes

* use the cropped 2021 mark as the plugin icon ([#18](https://github.com/tbaur/homebridge-navilink/issues/18)) ([062cc0b](https://github.com/tbaur/homebridge-navilink/commit/062cc0b1dcc2d14de6810a45844dadc2108687d1))

## [1.0.1](https://github.com/tbaur/homebridge-navilink/compare/v1.0.0...v1.0.1) (2026-09-20)


### Bug Fixes

* keep the diagnostic heartbeat on the short mqtt token ([#16](https://github.com/tbaur/homebridge-navilink/issues/16)) ([5097514](https://github.com/tbaur/homebridge-navilink/commit/509751421e117fd785594cbf269996cdd1bad85d))

## [1.0.0](https://github.com/tbaur/homebridge-navilink/compare/v0.1.4...v1.0.0) (2026-09-20)


### Miscellaneous Chores

* set the next release to 1.0.0 ([f894264](https://github.com/tbaur/homebridge-navilink/commit/f8942640881199bba34ab548c8e8eae1f62d3c4a))

## [0.1.4](https://github.com/tbaur/homebridge-navilink/compare/v0.1.3...v0.1.4) (2026-09-20)


### Bug Fixes

* align the diagnostics slider and keep undiscovered hardware off ([#10](https://github.com/tbaur/homebridge-navilink/issues/10)) ([298a06c](https://github.com/tbaur/homebridge-navilink/commit/298a06cdd2f0835b829dd3f2b8b02595f28f9224))

## [0.1.3](https://github.com/tbaur/homebridge-navilink/compare/v0.1.2...v0.1.3) (2026-09-20)


### Bug Fixes

* use a diagnostics slider and name the mqtt channel ([#8](https://github.com/tbaur/homebridge-navilink/issues/8)) ([324d700](https://github.com/tbaur/homebridge-navilink/commit/324d7006dda002ad0469599012c67222558aae53))

## [0.1.2](https://github.com/tbaur/homebridge-navilink/compare/v0.1.1...v0.1.2) (2026-09-20)


### Features

* add accessory name prefix and opt-in diagnostics ([#6](https://github.com/tbaur/homebridge-navilink/issues/6)) ([d18f3cd](https://github.com/tbaur/homebridge-navilink/commit/d18f3cd0890611e8ac596b182f01086a8149d5d7))

## [0.1.1](https://github.com/tbaur/homebridge-navilink/compare/v0.1.0...v0.1.1) (2026-09-19)


### Bug Fixes

* align the version-bump table with release-please before 1.0 ([#2](https://github.com/tbaur/homebridge-navilink/issues/2)) ([b35aea7](https://github.com/tbaur/homebridge-navilink/commit/b35aea7c30fd23de88c0dd81d0a23119ee6fd20b))
* drop the removed OSV --skip-git flag ([#4](https://github.com/tbaur/homebridge-navilink/issues/4)) ([655cf3b](https://github.com/tbaur/homebridge-navilink/commit/655cf3beededed5eafbd0ac0f7dc21e4c18c702a))
* read FirmwareRevision from package.json in tests ([#5](https://github.com/tbaur/homebridge-navilink/issues/5)) ([d263493](https://github.com/tbaur/homebridge-navilink/commit/d2634938622739d1adf559bd0c099c0305be915d))

## Changelog

All notable changes to this project are documented here. This file is generated by
[release-please](https://github.com/googleapis/release-please) from Conventional Commit
messages; do not edit it by hand. See [RELEASING.md](RELEASING.md).
