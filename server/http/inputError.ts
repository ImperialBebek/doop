/** Input that cannot be used, said in words for whoever gave it. A route answers it as a 400
 *  (server/http/apiRoute.ts), an agent's tool as its error. */
export class InputError extends Error {}
