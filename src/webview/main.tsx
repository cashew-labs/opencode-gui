import { render } from 'solid-js/web';
import SimpleChat from './SimpleChat';
import { vscode, hasVscodeApi } from './utils/vscode';
import { startStandaloneBridge, readStandaloneConfig } from './simpleBridge';
import './App.css';
import './simple.css';

// Report any unhandled errors to the extension host so we can diagnose
// webview crashes from the Output panel.
window.addEventListener('error', (event) => {
  try {
    if (hasVscodeApi) {
      vscode.postMessage({
        type: 'log',
        level: 'error',
        message: `[webview-crash] ${event.message} at ${event.filename}:${event.lineno}:${event.colno}`,
        data: event.error?.stack ?? '',
      });
    }
  } catch { /* best effort */ }
});

window.addEventListener('unhandledrejection', (event) => {
  try {
    if (hasVscodeApi) {
      vscode.postMessage({
        type: 'log',
        level: 'error',
        message: `[webview-unhandled-rejection] ${event.reason}`,
        data: event.reason?.stack ?? '',
      });
    }
  } catch { /* best effort */ }
});

if (hasVscodeApi) {
  vscode.postMessage({ type: 'log', level: 'info', message: '[main.tsx] loaded, rendering...' });
} else {
  // Standalone mode (Playwright harness, or any page with window.OPENCODE_CONFIG):
  // run the chat host in-page instead of waiting on the extension.
  try {
    startStandaloneBridge(readStandaloneConfig());
  } catch (error) {
    console.error('[main.tsx] standalone bridge failed', error);
  }
}

// The lean Copilot-style chat is the whole webview now; the previous
// agent UI (App + providers + store) lives in git history and the stash.
//
// Every HTML entry loads this same bundle (the build merges all chunks into
// main.js), so the chat mounts only when the page actually has a #root —
// the UI Kit playground uses #uikit-root and renders its own tree.
const chatRoot = document.getElementById('root');
if (chatRoot) {
  try {
    render(() => <SimpleChat />, chatRoot);
    if (hasVscodeApi) {
      vscode.postMessage({ type: 'log', level: 'info', message: '[main.tsx] render() completed successfully' });
    }
  } catch (error) {
    if (hasVscodeApi) {
      vscode.postMessage({
        type: 'log',
        level: 'error',
        message: `[webview-render-error] ${error}`,
        data: (error as Error)?.stack ?? '',
      });
    }
  }
}
