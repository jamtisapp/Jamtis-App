// Adapter for the vendored chat panel (./chat.js imports these names). The pad's
// sign-in lives in /js/social-signin.js; "wallet" in these names is the World's
// word for the profile id, which is not a wallet and holds nothing.
export { signIn, isSignedIn, authHeaders, canSign, profileId as currentWallet } from '../../social-signin.js'
