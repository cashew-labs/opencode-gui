import { render } from 'solid-js/web';
import App from './App';
import { OpenCodeProvider } from './hooks/useOpenCode';
import { SyncProvider } from './state/sync';
import SimpleChat from './SimpleChat';
import { vscode, hasVscodeApi } from './utils/vscode';
import { startStandaloneBridge, readStandaloneConfig } from './simpleBridge';
import './App.css';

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

try {
  const root = document.getElementById('root');
  if (root?.dataset.chat === 'lite') {
    if (!hasVscodeApi) startStandaloneBridge(readStandaloneConfig());
    render(() => <SimpleChat />, root);
  } else if (root) {
    render(
      () => (
        <OpenCodeProvider>
          <SyncProvider>
            <App />
          </SyncProvider>
        </OpenCodeProvider>
      ),
      root,
    );
  }
  if (hasVscodeApi) {
    vscode.postMessage({ type: 'log', level: 'info', message: '[main.tsx] render() completed successfully' });
  }
} catch (error) {
  console.error('[OpenCode] Error rendering webview:', error);
  if (hasVscodeApi) {
    try {
      vscode.postMessage({
        type: 'log',
        level: 'error',
        message: `[webview-render-error] ${error}`,
        data: (error as Error)?.stack ?? '',
      });
    } catch { /* best effort */ }
  }
}
