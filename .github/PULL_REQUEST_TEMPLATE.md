## Description

In a few sentences: what did you change, and why?

## Type of Change

- [ ] Bug fix (fixes a problem and doesn't break anything)
- [ ] New feature (adds something and doesn't break anything)
- [ ] Breaking change (a fix or feature that changes how something already works)
- [ ] Documentation update

## Testing

- [ ] I added or updated tests
- [ ] All tests pass (`npm test`)
- [ ] The linter passes (`npm run lint`)
- [ ] I tried it on real hardware, if this changes what the plugin sends to an appliance or how it reads an answer (say which model and firmware)

## Checklist

- [ ] The code follows the existing style
- [ ] I reviewed my own code
- [ ] I added comments where the logic is complex
- [ ] I updated the docs if they needed it
- [ ] I rebuilt `dist/` and committed it (`npm run build`). CI fails if it doesn't match `src/`
- [ ] Accessories keep their identity, or I explained below what happens to them (if an identity changes, HomeKit creates the accessory again, and it loses its room and automations)
- [ ] The PR title is a Conventional Commit (release-please writes CHANGELOG.md, so don't edit it by hand)

## Related Issues

Closes #

## Additional Notes

Anything else that reviewers should know.
