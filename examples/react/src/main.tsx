import { Sentinel } from '@didisouzacosta/sentinel/browser';
import { rootErrorHandlers } from '@didisouzacosta/sentinel/react';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';

// 1. The browser SDK, first: page errors, rejected promises and breadcrumbs.
Sentinel.start({
	dsn: import.meta.env.VITE_SENTINEL_DSN,
	release: `sentinel-react-example@${import.meta.env.VITE_RELEASE ?? 'dev'}`,
	environment: import.meta.env.MODE,
});

// 2. React 19's root handlers: the component stack, and the errors boundaries catch.
const container = document.getElementById('root');
if (container) {
	createRoot(container, rootErrorHandlers()).render(
		<StrictMode>
			<App />
		</StrictMode>,
	);
}
