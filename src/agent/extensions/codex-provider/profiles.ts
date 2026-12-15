import * as fs from "node:fs";
import * as path from "node:path";
import { TokenStore, type Credentials } from "./auth.js";

export class CodexProfiles {
  constructor(private readonly dir: string) {}

  active(): string {
    const file = path.join(this.dir, "active.json");

    let value: unknown;
    try {
      value = JSON.parse(fs.readFileSync(file, "utf-8"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return "default";
      throw new Error("Cannot read the active Codex profile. Select one with agent-sh auth use codex <name>.");
    }
    if (
      typeof value !== "object" ||
      value === null ||
      !("profile" in value) ||
      typeof value.profile !== "string"
    ) {
      throw new Error("active profile pointer is malformed");
    }
    this.validateName(value.profile);
    return value.profile;
  }

  store(name: string): TokenStore {
    this.validateName(name);
    return new TokenStore(name === "default"
      ? path.join(this.dir, "auth.json")
      : path.join(this.dir, "profiles", `${name}.json`));
  }

  names(): string[] {
    const profiles = path.join(this.dir, "profiles");
    let files: string[];
    try {
      files = fs.readdirSync(profiles);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      files = [];
    }
    const named = files.filter(file => file.endsWith(".json") && file !== "default.json");
    return ["default", ...named.map(file => file.slice(0, -5))]
      .filter((name) => this.isValidName(name) && this.store(name).load() !== null)
      .sort();
  }

  use(name: string): void {
    if (!this.store(name).load()) throw new Error(`profile "${name}" has no credentials`);

    fs.mkdirSync(this.dir, { recursive: true });
    const file = path.join(this.dir, "active.json");
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ profile: name }) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  save(name: string, creds: Credentials): void {
    const store = this.store(name);
    const current = store.load();
    if (current && current.accountId !== creds.accountId) {
      throw new Error(`Profile "${name}" belongs to another account. Choose a new profile name.`);
    }
    fs.mkdirSync(path.dirname(store.file), { recursive: true });
    store.save(creds);
  }

  private isValidName(name: string): boolean {
    return name.length <= 64 && /^[a-z0-9][a-z0-9_-]*$/.test(name);
  }

  private validateName(name: string): void {
    if (!this.isValidName(name)) throw new Error("Invalid profile name. Use 1–64 lowercase letters, digits, underscores or hyphens, starting with a letter or digit.");
  }
}
