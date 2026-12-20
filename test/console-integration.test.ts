import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import ts from "typescript";
import { initialAccountFilter, updateAccountFilter } from "../client/console/statsFilters";
import { stripSystemMessageNoise } from "../client/console/subagentNoise";
import {
  UNIFIED_SCREEN_ID,
  UNIFIED_SETTINGS_ID,
  openUnifiedConsole,
  resolveInitialTab,
} from "../client/unified-navigation";
import contributeServer from "../index.server";
import { buildSparklines } from "../shared/analytics-math";
import { resolveActiveRate } from "../shared/pricing";
import { dataDir as consoleDataDir } from "../server/console/paths";
import { AccountStore } from "../server/console/store";
import { listAllCliAppDataDirs, locateConversationDb } from "../server/paths";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("antigravity-console integration", () => {
  it("preserves antigravity-accounts plugin-data directory for zero-relogin migration", () => {
    const prev = process.env.PASEO_HOME;
    const fakeHome = makeTempDir("paseo-home-");
    process.env.PASEO_HOME = fakeHome;
    try {
      assert.equal(consoleDataDir(), join(fakeHome, "plugin-data", "antigravity-accounts"));
    } finally {
      if (prev === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prev;
    }
  });

  it("telemetry paths discover conversation DBs inside antigravity-accounts profiles", () => {
    const prevPaseo = process.env.PASEO_HOME;
    const prevCli = process.env.ANTIGRAVITY_CLI_DATA_DIR;
    const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
    const root = makeTempDir("agy-profiles-");
    const fakePaseo = join(root, "paseo");
    const fakeCli = join(root, "default-cli");
    const fakeApp = join(root, "default-app");
    const profileCli = join(
      fakePaseo,
      "plugin-data",
      "antigravity-accounts",
      "profiles",
      "a12345678",
      "home",
      ".gemini",
      "antigravity-cli",
    );
    mkdirSync(join(profileCli, "conversations"), { recursive: true });
    const convId = "ec49188a-cfe0-4ed3-92b5-00cc2d1df88a";
    const dbPath = join(profileCli, "conversations", `${convId}.db`);
    writeFileSync(dbPath, "");

    process.env.PASEO_HOME = fakePaseo;
    process.env.ANTIGRAVITY_CLI_DATA_DIR = fakeCli;
    process.env.ANTIGRAVITY_APP_DATA_DIR = fakeApp;
    try {
      const dirs = listAllCliAppDataDirs();
      assert.ok(dirs.includes(profileCli));
      const found = locateConversationDb(convId);
      assert.ok(found);
      assert.equal(found.dbPath, dbPath);
      assert.equal(found.appDataDir, profileCli);
      assert.equal(found.source, "cli");
    } finally {
      if (prevPaseo === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevPaseo;
      if (prevCli === undefined) delete process.env.ANTIGRAVITY_CLI_DATA_DIR;
      else process.env.ANTIGRAVITY_CLI_DATA_DIR = prevCli;
      if (prevApp === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
      else process.env.ANTIGRAVITY_APP_DATA_DIR = prevApp;
    }
  });

  it("AccountStore loads and updates persisted accounts.json cleanly", async () => {
    const root = makeTempDir("agy-store-");
    const file = join(root, "accounts.json");
    const store = new AccountStore(() => file);
    const initial = await store.load();
    assert.equal(initial.defaultAccountId, "default");
    assert.deepEqual(initial.accounts, []);

    const createdId = store.newAccountId();
    await store.update((draft) => {
      draft.accounts.push({
        id: createdId,
        label: "Work",
        createdAt: new Date().toISOString(),
        email: "work@example.com",
        credentialFiles: [],
        unsafeDetail: null,
        fallbackEnabled: true,
        note: "primary",
      });
      draft.defaultAccountId = createdId;
    });

    const reloaded = new AccountStore(() => file);
    const loaded = await reloaded.load();
    assert.equal(loaded.defaultAccountId, createdId);
    assert.equal(loaded.accounts.length, 1);
    assert.equal(loaded.accounts[0]?.label, "Work");
  });

  it("stripSystemMessageNoise removes SessionStart hook blocks and preserves user prompt", () => {
    const raw =
      "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\nHook rules\n</SYSTEM_MESSAGE>\n\nInspect the server module.\n<SYSTEM_MESSAGE>\nExtra\n</SYSTEM_MESSAGE>";
    assert.equal(stripSystemMessageNoise(raw), "Inspect the server module.");
    assert.equal(stripSystemMessageNoise("<SYSTEM_MESSAGE>only system</SYSTEM_MESSAGE>"), "");
    assert.equal(stripSystemMessageNoise("Plain task text"), "Plain task text");
  });

  it("server entrypoint registers telemetry + console handlers without RPC collisions", async () => {
    const prevPaseo = process.env.PASEO_HOME;
    process.env.PASEO_HOME = makeTempDir("agy-server-wire-");
    try {
      const rpcNames = new Set<string>();
      const duplicateRpcs: string[] = [];
      const hookNames: string[] = [];
      let usageSources = 0;
      let settingsRegistered = 0;

      const fakeServer = {
        registerSettings() {
          settingsRegistered += 1;
          return {
            read: async () => ({ status: "ready", values: { includeDesktopApp: true, pricingMode: "promo" } }),
            subscribe: () => () => {},
          };
        },
        handle(contract: { name: string }) {
          if (rpcNames.has(contract.name)) duplicateRpcs.push(contract.name);
          rpcNames.add(contract.name);
          return () => {};
        },
        addHook(name: string) {
          hookNames.push(name);
          return () => {};
        },
        registerUsageSource() {
          usageSources += 1;
          return () => {};
        },
      };

      const stop = contributeServer(fakeServer as never);
      assert.deepEqual(duplicateRpcs, []);
      assert.equal(settingsRegistered, 1);
      assert.equal(usageSources, 1);
      assert.equal(existsSync(resolve("assets/antigravity-mark.svg")), true);
      assert.ok(rpcNames.has("agy-telemetry.session-batch"));
      assert.ok(rpcNames.has("agy-telemetry.dashboard-summary"));
      assert.ok(rpcNames.has("accounts.list"));
      assert.ok(rpcNames.has("subagents.list"));
      assert.ok(rpcNames.has("artifacts.list"));
      assert.ok(rpcNames.has("orchestrator.get"));
      assert.ok(hookNames.includes("agent.create.before"));
      assert.ok(hookNames.includes("agent.open.before"));
      assert.ok(hookNames.includes("agent.turn.before"));
      assert.ok(hookNames.includes("agent.turn.after"));
      await stop();
    } finally {
      if (prevPaseo === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevPaseo;
    }
  });

  it("client entrypoints register distinct contribution IDs with no collisions", () => {
    const files = [resolve("index.client.tsx"), resolve("client/console/register.tsx")];
    const methods = new Set([
      "addScreen",
      "addSettingsScreen",
      "addSidebarHeaderItem",
      "addSidebarFooterItem",
      "addWorkspaceRowBadgeItem",
      "addCommandCenterItem",
      "addSlashCommand",
      "addComposerItem",
      "addAgentPanel",
      "addTimelineTransformer",
    ]);
    const seen = new Map<string, Set<string>>();
    const duplicates: string[] = [];

    for (const file of files) {
      const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      function visit(node: ts.Node) {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          methods.has(node.expression.name.text) &&
          node.arguments.length > 0 &&
          ts.isObjectLiteralExpression(node.arguments[0])
        ) {
          const method = node.expression.name.text;
          const keyName = method === "addSlashCommand" ? "name" : "id";
          for (const prop of node.arguments[0].properties) {
            if (ts.isPropertyAssignment(prop) && prop.name.getText(sf) === keyName) {
              const id = prop.initializer.getText(sf).replace(/^['"]|['"]$/g, "");
              let set = seen.get(method);
              if (!set) {
                set = new Set();
                seen.set(method, set);
              }
              if (set.has(id)) duplicates.push(`${method}:${id}`);
              set.add(id);
            }
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(sf);
    }

    assert.deepEqual(duplicates, []);
    assert.deepEqual([...(seen.get("addScreen") ?? [])].sort(), ["UNIFIED_SCREEN_ID"]);
    assert.deepEqual([...(seen.get("addSettingsScreen") ?? [])].sort(), ["UNIFIED_SETTINGS_ID"]);
    assert.deepEqual([...(seen.get("addSidebarHeaderItem") ?? [])].sort(), ["agy-telemetry-nav"]);
    assert.deepEqual([...(seen.get("addSidebarFooterItem") ?? [])].sort(), ["accounts"]);
    assert.deepEqual([...(seen.get("addSlashCommand") ?? [])].sort(), ["telemetry"]);
    assert.deepEqual([...(seen.get("addComposerItem") ?? [])].sort(), ["account", "context", "speed"]);
    assert.deepEqual([...(seen.get("addAgentPanel") ?? [])].sort(), ["ARTIFACTS_PANEL_ID", "SUBAGENT_PANEL_ID"]);
  });

  it("unified navigation resolves initial tab and deep-link params cleanly", () => {
    assert.equal(resolveInitialTab(undefined), "accounts");
    assert.equal(resolveInitialTab({}), "accounts");
    assert.equal(resolveInitialTab({ tab: "telemetry" }), "telemetry");
    assert.equal(resolveInitialTab({ tab: "logs" }), "logs");
    assert.equal(resolveInitialTab({ tab: "settings" }), "settings");
    assert.equal(resolveInitialTab({ conversation: "conv-bill-1" }), "accounts");
    assert.equal(resolveInitialTab({ conversationId: "conv-tel-1" }), "telemetry");
    assert.equal(resolveInitialTab({ tab: "logs", conversationId: "conv-tel-1" }), "logs");

    const calls: unknown[] = [];
    const fakeClient = {
      openScreen(arg: unknown) {
        calls.push(arg);
      },
    };
    openUnifiedConsole(fakeClient as never, { tab: "telemetry", conversationId: "abc-123" });
    assert.deepEqual(calls[0], {
      screenId: UNIFIED_SCREEN_ID,
      params: { tab: "telemetry", conversationId: "abc-123" },
    });
    assert.equal(UNIFIED_SCREEN_ID, "dashboard");
    assert.equal(UNIFIED_SETTINGS_ID, "agy-settings");
  });

  it("all client sources (excluding client/web.ts) pass strict React Native boundary AST audit", () => {
    const clientRoot = resolve("client");
    const globals = new Set(["window", "document", "localStorage", "navigator"]);
    const violations: string[] = [];

    function walkFiles(dir: string): string[] {
      const out: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walkFiles(full));
        else if (/\.tsx?$/.test(entry.name)) out.push(full);
      }
      return out;
    }

    const sources = [resolve("index.client.tsx"), ...walkFiles(clientRoot)].filter(
      (file) => relative(clientRoot, file) !== "web.ts",
    );
    const program = ts.createProgram(sources, {
      noLib: true,
      noResolve: true,
      types: [],
      jsx: ts.JsxEmit.Preserve,
    });
    const checker = program.getTypeChecker();

    for (const source of sources) {
      const rel = relative(clientRoot, source);
      const sf = program.getSourceFile(source)!;
      for (const stmt of sf.statements) {
        if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
          const spec = stmt.moduleSpecifier.text;
          if (spec.startsWith("node:") || /(^|\/)server(\/|$)/.test(spec)) {
            violations.push(`${rel}: forbidden import ${spec}`);
          }
        }
      }
      function visit(node: ts.Node) {
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
          if (/^[a-z]/.test(node.tagName.getText(sf))) {
            violations.push(`${rel}: intrinsic JSX <${node.tagName.getText(sf)}>`);
          }
        } else if (ts.isIdentifier(node)) {
          const isProp = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node;
          const isField = ts.isPropertyAssignment(node.parent) && node.parent.name === node;
          const isLocal = checker.getSymbolAtLocation(node)?.declarations?.some((d) => d.getSourceFile() === sf);
          if (globals.has(node.text) && !isProp && !isField && !isLocal) {
            violations.push(`${rel}: browser global ${node.text}`);
          }
          if (node.text === "className" || node.text === "onClick") {
            violations.push(`${rel}: web prop ${node.text}`);
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(sf);
    }

    assert.deepEqual(violations, []);
  });

  it("usage account filter defaults to all accounts even with multiple signed-in accounts", () => {
    const slots = [
      { kind: "system" as const, isDefaultForNewAgents: true, email: "a@example.com", status: "signed-in" as const },
      { kind: "profile" as const, isDefaultForNewAgents: false, email: "b@example.com", status: "signed-in" as const },
    ];
    const init = initialAccountFilter(slots);
    assert.equal(init.accountId, null);
    assert.equal(init.userPickedAccount, false);

    const synced = updateAccountFilter(init, {
      type: "sync",
      activeEmail: "a@example.com",
      multiple: true,
      observedAt: 1000,
    });
    assert.equal(synced.accountId, null);

    const picked = updateAccountFilter(synced, { type: "pick", accountId: "b@example.com" });
    assert.equal(picked.accountId, "b@example.com");
    assert.equal(picked.userPickedAccount, true);
  });

  it("buildSparklines includes per-bucket cacheHitPct series", () => {
    const base = 1_700_000_000_000;
    const spark = buildSparklines(
      [
        {
          timestampMs: base + 100,
          inputTokens: 100,
          cacheReadTokens: 900,
          totalTokens: 1050,
          costUsd: 0.02,
        } as Parameters<typeof buildSparklines>[0][number],
      ],
      base,
      base + 4000,
      4,
    );
    assert.equal(spark.requests.length, 4);
    assert.equal(spark.cacheHitPct.length, 4);
    assert.equal(spark.cacheHitPct[0], 90);
    assert.equal(spark.cacheHitPct[1], 0);
  });

  it("resolveActiveRate matches Gemini Neon/Carbon display names and responseModel fallback", () => {
    const neon = resolveActiveRate({ model: "Gemini Neon (High)", responseModel: "gemini-4-neon" });
    assert.ok(neon != null);
    assert.equal(neon.input, 3);
    assert.equal(neon.output, 15);

    const fallback = resolveActiveRate({ model: "Custom Alias", responseModel: "gemini-4-neon" });
    assert.ok(fallback != null);
    assert.equal(fallback.input, 3);
  });
});
