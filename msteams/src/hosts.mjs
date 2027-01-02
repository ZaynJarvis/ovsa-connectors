// SPDX-License-Identifier: AGPL-3.0
// Microsoft's public cloud.
export const HOSTS = {
  login: 'https://login.microsoftonline.com',
  // Where Teams gives out sockets, and the keys it signs its requests with.
  socket: region => `https://${region}.botapi.skype.com/v3/websockets/connect`,
  keys: 'https://login.botframework.com/v1/.well-known/openidconfiguration',
  service: 'https://smba.trafficmanager.net/teams',
  graph: 'https://graph.microsoft.com/v1.0',
};
