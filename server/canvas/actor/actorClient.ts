/** The standalone client uses the runtime's DURABLE_ACTORS_* settings.
 *  Keep the same single import for the server, local tools and isolated tests. */
export { actors, type SocketGrant } from '../../../generated/actors/index.js'
