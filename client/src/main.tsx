import React from 'react';
import { createRoot } from 'react-dom/client';
import './common/random-uuid';
import './styles/cascade';
import { App } from './app/App';
import { AreaBoundary } from './common/AreaBoundary';
import { registerServiceWorker } from './notifications/push';

// AreaBoundary logs what it catches, with the name of the area; React would only repeat it.
createRoot(document.getElementById('root')!, { onCaughtError: () => {} })
  .render(<React.StrictMode><AreaBoundary area="Agent Session Tower" whole><App /></AreaBoundary></React.StrictMode>);
registerServiceWorker();
