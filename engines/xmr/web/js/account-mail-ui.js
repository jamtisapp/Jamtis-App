/** Copy and control state for account email features. Kept pure for UI tests. */
export function accountMailUi(mailEnabled) {
  if (mailEnabled) {
    return {
      chooserLine: 'Email, a password and a code from an authenticator app.',
      chooserSay: 'Email: a password plus a 6-digit code from an app like Aegis or 2FAS. Familiar, and you can get in from any device.',
      signInLead: 'No email sign-in yet? Sign in another way first, then add it from your account. Email aliases (Proton, SimpleLogin) are welcome; we never show your email or send marketing.',
      unlockDisabled: false,
      unlockText: 'Locked out? Email me an unlock link',
      unlockHelp: '',
      enrollmentState: 'Off',
      enrollmentDetail: 'Email, password and authenticator code. Your email is stored locked; it is never shown, not even to you.',
      enrollmentButton: 'Set up',
      enrollmentDisabled: false,
      pinLocked: 'This passkey’s PIN is locked after too many wrong tries. Use the unlock link we emailed you, or sign in another way.',
    }
  }
  return {
    chooserLine: 'Existing email sign-in still works. New email setup is unavailable.',
    chooserSay: 'Existing email accounts can still sign in with a password and authenticator code. This server cannot send enrollment or unlock emails.',
    signInLead: 'Existing email sign-in remains available. This server cannot send new enrollment or unlock emails, so use a passkey or recovery key if you need another way in.',
    unlockDisabled: true,
    unlockText: 'Unlock email unavailable',
    unlockHelp: 'This server cannot send unlock links. Sign in with a passkey or recovery key instead.',
    enrollmentState: 'Unavailable',
    enrollmentDetail: 'This server cannot send enrollment emails. Existing email sign-in remains available.',
    enrollmentButton: 'Set up unavailable',
    enrollmentDisabled: true,
    pinLocked: 'This passkey’s PIN is locked after too many wrong tries. Sign in with your recovery key or another passkey.',
  }
}
