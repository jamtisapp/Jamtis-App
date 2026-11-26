# Sapling SDK derivative

These modules are adapted from the original TypeScript source embedded in the source map of `@saplingcash/sdk` version **0.1.0**, downloaded from npm on **2026-10-07**.

Archive: https://registry.npmjs.org/@saplingcash/sdk/-/sdk-0.1.0.tgz
Documentation: https://sapling.cash/docs/api/sdk

The package includes an MIT license, retained in this directory. This is a fork of SDK safety and confirmation code, **not** a copy of Sapling's website or deployed vault program. The archive includes a vault IDL, but not the Rust implementation needed to redeploy that vault.

Changes:
- TypeScript types removed for this JavaScript application.
- ZEC-specific names generalized to expected input/output mints; wXMR is pinned by the caller.
- Token account decoding uses the installed SPL Token library rather than manual layout decoding.
- Missing simulation accounts are treated as failure, not zero cost.
- Confirmation timeout and transaction signatures remain explicit to avoid silent duplicate submissions.
- Wallet message modifications are refused before co-signing rather than accepted with additional instructions.
- Fees use the live Pump schedule. No fee is redirected to Sapling or an undeployed Monerochan vault.
