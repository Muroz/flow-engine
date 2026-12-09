# Pinned protocol check

`plugin-check`, `validate.mjs`, `version.json` and `schemas/` are copied unchanged from repo-dashboard's `protocol/` folder at commit `c6c768a` (protocol versions 0 and 1). The plugin's tests run this copy, so a protocol change in repo-dashboard can't break them unnoticed, and a plugin change that breaks the protocol fails here.

To move to a newer protocol, copy the same files from repo-dashboard's `protocol/` again, update the commit above and run `pnpm test`.
