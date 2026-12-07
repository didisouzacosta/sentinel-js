import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
	plugins: [react()],
	// The SDK is linked from the repository (file:../..), which has a React of its own for its
	// tests: one React for the whole page. An app that installs the SDK from npm needs no dedupe.
	resolve: { dedupe: ['react', 'react-dom'] },
});
