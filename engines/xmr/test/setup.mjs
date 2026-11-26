// Preloaded into every test process (package.json: node --import ./test/setup.mjs).
// Pins the daemon to a closed loopback port before server/config.js reads the
// environment, so no test reads fees or chain height from a monerod that
// happens to be running on this machine. Tests that need a daemon inject a
// fake one explicitly (see test/attack/helpers.mjs fakeDaemon).
process.env.XMRPAD_DAEMON_RPC = 'http://127.0.0.1:9/json_rpc'
process.env.XMRPAD_DAEMON_URL_2 = ''
// The launchpad-pool dynamic LP fee (config.js POOL_LP_FEE_ON, on by default)
// is off for the suite at large, so every older test keeps the rules and pool
// prices it was written against. Its own tests switch it on per book
// (`new Book(..., { poolLpFee: true })`, test/lp-fee-launchpad.test.mjs).
process.env.XMRPAD_POOL_LP_FEE ??= 'off'
