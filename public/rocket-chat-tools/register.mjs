import { rocketChatActionHandlers } from './verified-operations.mjs';

import('acde:actions').then(({ actions }) => {
  const handlers = rocketChatActionHandlers(() => ({
    userId: window.dopameAuthenticatedUser,
    authToken: localStorage.getItem('Meteor.loginToken'),
  }));
  for (const [name, action] of Object.entries(handlers)) actions.handle(name, action);
}).catch((error) => console.warn('Rocket.Chat actions:', error.message));
