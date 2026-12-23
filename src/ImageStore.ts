// Image store — persists conversation images (outgoing and incoming) so they
// survive webview reloads, can be resolved by the retry path, and can be
// shared with QuestionGate's cache.
//
// Layout: <globalStorage>/images/<messageId-or-store>/<imageId>.<ext>
// An index.json per message keeps name/mime/size metadata next to the bytes.
//
// Webviews cannot load file: URLs directly, so stored images are exposed as
// vscode-resource URIs (vscode.window.registerFileDecorationProvider is not
// needed; the host converts them with asWebviewUri on resolve).

import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";

export interface StoredImage {
  id: string;
  name: string;
  mime: string;
  size?: number;
  /** Absolute path of the stored bytes. */
  file: string;
  messageId?: string;
  origin: "outgoing" | "incoming";
  storedAt: number;
}

interface ImageIndexEntry {
  id: string;
  name: string;
  mime: string;
  size?: number;
  file: string;
  origin: "outgoing" | "incoming";
  storedAt: number;
}

const EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/bmp": "bmp",
  "image/avif": "avif"
};

function safeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 120) || "image";
}

export class ImageStore {
  constructor(private readonly root: string) {}

  private messageDir(messageId?: string): string {
    return path.join(this.root, safeSegment(messageId ?? "unassigned"));
  }

  private indexPath(messageId?: string): string {
    return path.join(this.messageDir(messageId), "index.json");
  }

  private readIndex(messageId?: string): ImageIndexEntry[] {
    try {
      const raw = fs.readFileSync(this.indexPath(messageId), "utf8");
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as ImageIndexEntry[]) : [];
    } catch {
      return [];
    }
  }

  private writeIndex(messageId: string | undefined, entries: ImageIndexEntry[]) {
    try {
      fs.mkdirSync(this.messageDir(messageId), { recursive: true });
      const temp = `${this.indexPath(messageId)}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(entries, null, 2));
      fs.renameSync(temp, this.indexPath(messageId));
    } catch {
      /* disk errors must not break the chat */
    }
  }

  /**
   * Store an image carried as a data: URL (or an existing file path) and
   * return its record. Duplicate ids overwrite, so re-sending the same
   * messageId with the same image is idempotent.
   */
  async put(image: {
    id: string;
    name: string;
    mime: string;
    url: string;
    size?: number;
    origin: "outgoing" | "incoming";
    messageId?: string;
  }): Promise<StoredImage> {
    const dir = this.messageDir(image.messageId);
    fs.mkdirSync(dir, { recursive: true });
    const ext = EXT_BY_MIME[image.mime] ?? "bin";
    const file = path.join(dir, `${safeSegment(image.id)}.${ext}`);

    if (image.url.startsWith("data:")) {
      const comma = image.url.indexOf(",");
      const header = image.url.slice(0, comma);
      const payload = image.url.slice(comma + 1);
      const buffer = header.includes(";base64")
        ? Buffer.from(payload, "base64")
        : Buffer.from(decodeURIComponent(payload), "utf8");
      fs.writeFileSync(file, buffer);
    } else if (image.url.startsWith("file://")) {
      const source = decodeURIComponent(image.url.replace(/^file:\/\//, ""));
      fs.copyFileSync(source, file);
    } else {
      // http(s) or other: fetch through the extension host.
      const res = await fetch(image.url);
      const buffer = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(file, buffer);
    }

    const entries = this.readIndex(image.messageId).filter((entry) => entry.id !== image.id);
    const entry: ImageIndexEntry = {
      id: image.id,
      name: image.name,
      mime: image.mime,
      size: image.size ?? fs.statSync(file).size,
      file,
      origin: image.origin,
      storedAt: Date.now()
    };
    entries.push(entry);
    this.writeIndex(image.messageId, entries);
    return { ...entry, messageId: image.messageId };
  }

  /** List stored images for a message (newest first). */
  list(messageId: string): StoredImage[] {
    return this.readIndex(messageId)
      .map((entry) => ({ ...entry, messageId }))
      .sort((a, b) => b.storedAt - a.storedAt);
  }

  /** Read one stored image's bytes. */
  read(messageId: string, imageId: string): Buffer | undefined {
    const entry = this.readIndex(messageId).find((item) => item.id === imageId);
    if (!entry) return undefined;
    try {
      return fs.readFileSync(entry.file);
    } catch {
      return undefined;
    }
  }

  /** Absolute path for a stored image, when present on disk. */
  pathOf(messageId: string, imageId: string): string | undefined {
    const entry = this.readIndex(messageId).find((item) => item.id === imageId);
    if (!entry) return undefined;
    return fs.existsSync(entry.file) ? entry.file : undefined;
  }

  remove(messageId: string, imageId: string) {
    const entries = this.readIndex(messageId);
    const entry = entries.find((item) => item.id === imageId);
    if (entry) {
      try {
        fs.rmSync(entry.file, { force: true });
      } catch {
        /* best effort */
      }
    }
    this.writeIndex(messageId, entries.filter((item) => item.id !== imageId));
  }
}

/**
 * Convert a stored file into a webview-loadable URI. Webviews cannot read
 * file: URLs, so the host hands the image to the webview as a data URL for
 * small images and as a vscode-resource URI otherwise.
 */
export function toWebviewImageUri(
  webview: vscode.Webview,
  file: string,
  mime: string,
  maxInlineBytes = 512 * 1024
): string {
  try {
    const stats = fs.statSync(file);
    if (stats.size <= maxInlineBytes) {
      const buffer = fs.readFileSync(file);
      return `data:${mime};base64,${buffer.toString("base64")}`;
    }
  } catch {
    /* fall through to resource uri */
  }
  return webview.asWebviewUri(vscode.Uri.file(file)).toString();
}