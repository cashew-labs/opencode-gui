import { render } from 'solid-js/web';
import App from './App';
import { OpenCodeProvider } from './hooks/useOpenCode';
import { SyncProvider } from './state/sync';
import './App.css';

// Report any unhandled errors to the extension host so we can diagnose
// webview crashes from the Output panel.
window.addEventListener('error', (event) => {
  try {
    const vscode = (window as any).vscode;
    if (vscode) {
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
    const vscode = (window as any).vscode;
    if (vscode) {
      vscode.postMessage({
        type: 'log',
        level: 'error',
        message: `[webview-unhandled-rejection] ${event.reason}`,
        data: event.reason?.stack ?? '',
      });
    }
  } catch { /* best effort */ }
});

console.info('[OpenCode] main.tsx loaded, rendering...');

try {
  render(
    () => (
      <OpenCodeProvider>
        <SyncProvider>
          <App />
        </SyncProvider>
      </OpenCodeProvider>
    ),
    document.getElementById('root')!
  );
  console.info('[OpenCode] render() completed successfully');
} catch (error) {
  console.error('[OpenCode] Error rendering webview:', error);
  try {
    const vscode = (window as any).vscode;
    if (vscode) {
      vscode.postMessage({
        type: 'log',
        level: 'error',
        message: `[webview-render-error] ${error}`,
        data: (error as Error)?.stack ?? '',
      });
    }
  } catch { /* best effort */ }
}
