/** @internal Statuses refusing an emulation request for what it is, e.g. a too large body:
 * only the commands in it fail, the connection goes on. */
export const refusedStatuses = [400, 413, 429];
