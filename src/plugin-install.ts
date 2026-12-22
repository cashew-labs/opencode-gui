import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// Registers/unregisters the bundled question-gate OpenCode plugin.
//
// OpenCode loads plugins listed in the "plugin" array of its global config
// (~/.config/opencode/opencode.json). The bundled plugin lives at
// <extensionPath>/plugin/question-gate.mjs; we install it by copying it to
// ~/.question-gate/question-gate.mjs (the canonical location the old
// QuestionGate extension used) and adding that path to the config array.
// Deregister removes the entry (and leaves the file in place for reuse).

const PLUGIN_FILE_NAME = "question-gate.mjs";

function pluginDir(): string {
  return path.join(os.homedir(), ".question-gate");
}

function pluginPath(): string {
  return path.join(pluginDir(), PLUGIN_FILE_NAME);
}

function configPath(): string {
  return path.join(os.homedir(), ".config", "opencode", "opencode.json");
}

interface OpencodeConfig {
  plugin?: string[];
  [key: string]: unknown;
}

function readConfig(): OpencodeConfig {
  try {
    const raw = fs.readFileSync(configPath(), "utf8");
    const parsed = JSON.parse(raw) as OpencodeConfig;
    if (typeof parsed === "object" && parsed !== null) return parsed;
    return {};
  } catch {
    return {};
  }
}

function writeConfig(config: OpencodeConfig): void {
  const dir = path.dirname(configPath());
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(configPath(), JSON.stringify(config, null, 2) + "\n", "utf8");
}

/**
 * Copy the bundled plugin into ~/.question-gate and add it to the OpenCode
 * plugin array. Returns { ok, message } for display in the UI.
 */
export function registerPlugin(extensionPath: string): { ok: boolean; message: string } {
  try {
    const source = path.join(extensionPath, "plugin", PLUGIN_FILE_NAME);
    if (!fs.existsSync(source)) {
      return { ok: false, message: `QuestionGate plugin not found at ${source}.` };
    }

    const dir = pluginDir();
    fs.mkdirSync(dir, { recursive: true });
    const target = pluginPath();
    fs.copyFileSync(source, target);

    const config = readConfig();
    const plugins = Array.isArray(config.plugin) ? config.plugin : [];
    if (!plugins.includes(target)) {
      plugins.push(target);
      config.plugin = plugins;
      writeConfig(config);
      return { ok: true, message: `QuestionGate plugin installed. Restart OpenCode sessions to pick it up.` };
    }
    return { ok: true, message: `QuestionGate plugin already registered.` };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { ok: false, message: `Failed to install QuestionGate plugin: ${message}` };
  }
}

/**
 * Remove the plugin entry from the OpenCode plugin array. The copied file is
 * left in place so re-registering is instant.
 */
export function deregisterPlugin(_extensionPath: string): { ok: boolean; message: string } {
  try {
    const config = readConfig();
    const plugins = Array.isArray(config.plugin) ? config.plugin : [];
    const target = pluginPath();
    const next = plugins.filter((p) => p !== target);
    if (next.length === plugins.length) {
      return { ok: true, message: `QuestionGate plugin was not registered.` };
    }
    config.plugin = next;
    writeConfig(config);
    return { ok: true, message: `QuestionGate plugin removed. Restart OpenCode sessions to pick it up.` };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { ok: false, message: `Failed to remove QuestionGate plugin: ${message}` };
  }
}