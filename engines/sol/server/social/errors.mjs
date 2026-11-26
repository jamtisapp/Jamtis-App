/** An error the social layer shows to the user, with the HTTP status to answer with. */
export class IdentityError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
