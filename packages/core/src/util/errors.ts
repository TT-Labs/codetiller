/**
 * Something the person asking can put right: bad input, a task in the wrong state, a setting
 * that is missing. Its message is written for them. Any other error is a defect or an outage.
 */
export class UserError extends Error {
  override name = 'UserError'
}
