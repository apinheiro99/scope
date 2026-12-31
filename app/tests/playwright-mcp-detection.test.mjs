// tests/playwright-mcp-detection.test.mjs — CLI-aware Playwright MCP detection
// coverage in `doctor.ts`. CLI resolution precedence lives in
// tests/doctor-cli-resolution.test.mjs; this file owns the resolution × MCP
// coupling.
// Each scenario uses a fresh --target dir so no MCP config leaks across cases.
import { pass, fail, NODE, ROOT } from './helpers.mjs';
import { execFileSync } from 'child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

console.log('\ndoctor.ts — CLI-aware Playwright MCP detection');

const DOCTOR = join(ROOT, 'src/cli/doctor.ts');

// Claude Code can supply an MCP server from an installed plugin, which lives
// under the user's config dir rather than the project root (#2752). Every
// scenario therefore pins CLAUDE_CONFIG_DIR at an EMPTY dir by default, so a
// developer's real machine can never decide the result - the same isolation
// reasoning as the GIT_CONFIG_* pinning in test-all.mjs section 12c (#2569).
// Scenarios that exercise the plugin path pass their own CLAUDE_CONFIG_DIR.
const EMPTY_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'co-mcp-emptycfg-'));

function runDoctor(cwd, args, env) {
  try {
    const out = execFileSync(NODE, [DOCTOR, '--json', '--target', cwd, ...args], {
      cwd,
      // Order matters: the empty dir must override an ambient CLAUDE_CONFIG_DIR
      // from the developer's own shell, while a scenario's explicit env still wins.
      env: { ...process.env, CLAUDE_CONFIG_DIR: EMPTY_CONFIG_DIR, ...env },
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return JSON.parse(out);
  } catch (e) {
    return { _error: e.message, _stderr: e.stderr ? String(e.stderr) : '' };
  }
}

// Build a fake Claude Code config dir: settings.json (enabledPlugins) plus
// plugins/installed_plugins.json (installPath per plugin) plus each plugin's
// own .mcp.json - the exact three-file shape doctor resolves.
function makePluginHome({ key, enabled, mcpJson }) {
  const dir = mkdtempSync(join(tmpdir(), 'co-mcp-home-'));
  const installPath = join(dir, 'plugins', 'cache', 'marketplace', 'plugin', 'unknown');
  mkdirSync(installPath, { recursive: true });
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ enabledPlugins: { [key]: enabled } }));
  writeFileSync(
    join(dir, 'plugins', 'installed_plugins.json'),
    JSON.stringify({ version: 2, plugins: { [key]: [{ scope: 'user', installPath }] } }),
  );
  if (mcpJson !== null) writeFileSync(join(installPath, '.mcp.json'), mcpJson);
  return dir;
}

function expectWarn(state, msg) {
  if (state._error) { fail(`${msg}: doctor crashed: ${state._error}`); return false; }
  return true;
}

const PLAYWRIGHT_RE = /playwright mcp/i;

try {
  // 1. Default CLI (no flag/env/.env), no MCP config anywhere → warning fires.
  {
    const dir = mkdtempSync(join(tmpdir(), 'co-mcp-1-'));
    try {
      const state = runDoctor(dir, [], {});
      if (!expectWarn(state, '#1 default CLI no config')) {
        // already failed
      } else if (state.active_cli === 'claude'
          && state.cli_source === 'default'
          && state.playwright_mcp?.claude === false
          && Array.isArray(state.warnings)
          && state.warnings.some((w) => PLAYWRIGHT_RE.test(w) && /active cli: claude/i.test(w))) {
        pass('default CLI + no config → warning fires with default-CLI label');
      } else {
        fail(`#1 unexpected state: ${JSON.stringify(state)}`);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  // 2. .claude/settings.json has Playwright, default CLI is claude → no warning.
  {
    const dir = mkdtempSync(join(tmpdir(), 'co-mcp-2-'));
    try {
      mkdirSync(join(dir, '.claude'), { recursive: true });
      writeFileSync(join(dir, '.claude', 'settings.json'),
        JSON.stringify({ mcpServers: { playwright: { command: 'npx', args: ['@playwright/mcp'] } } }));
      const state = runDoctor(dir, [], {});
      if (!expectWarn(state, '#2 default CLI with Claude config')) {
        // already failed
      } else if (state.active_cli === 'claude'
          && state.cli_source === 'default'
          && state.playwright_mcp?.claude === true
          && Array.isArray(state.warnings)
          && !state.warnings.some((w) => PLAYWRIGHT_RE.test(w))) {
        pass('default CLI + Claude config → no warning');
      } else {
        fail(`#2 unexpected state: ${JSON.stringify(state)}`);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  // 9. --cli codex → known CLI without MCP scanner; warn (case B).
  //    active_cli is preserved verbatim ("codex"), cli_source='flag',
  //    playwright_mcp is {} (not claude), and the "skipped for CLI: codex"
  //    warning fires — distinct from case A (unknown CLI), which is silent.
  {
    const dir = mkdtempSync(join(tmpdir(), 'co-mcp-9-'));
    try {
      const state = runDoctor(dir, ['--cli', 'codex'], {});
      if (state._error) { fail(`#9 doctor crashed: ${state._error}`); }
      else if (state.active_cli === 'codex'
          && state.cli_source === 'flag'
          && Object.keys(state.playwright_mcp || {}).length === 0
          && Array.isArray(state.warnings)
          && state.warnings.some((w) => /Playwright MCP check skipped for CLI: codex/i.test(w))) {
        pass('--cli codex → known but unsupported, warn "skipped for CLI: codex"');
      } else {
        fail(`#9 unexpected state: ${JSON.stringify(state)}`);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  // 10. --cli vim (typo) → resolveActiveCli returns cli='unknown', source='flag'
  //     and emits one warning naming the bad value. MCP check is silent (the
  //     CLI-resolution layer already warned; MCP has nothing to add).
  {
    const dir = mkdtempSync(join(tmpdir(), 'co-mcp-10-'));
    try {
      const state = runDoctor(dir, ['--cli', 'vim'], {});
      if (state._error) { fail(`#10 doctor crashed: ${state._error}`); }
      else if (state.active_cli === 'unknown'
          && state.cli_source === 'flag'
          && Object.keys(state.playwright_mcp || {}).length === 0
          && Array.isArray(state.warnings)
          && state.warnings.length === 1
          && /Unknown --cli "vim"/.test(state.warnings[0])) {
        pass('--cli vim → unknown sentinel, one warning naming the bad value');
      } else {
        fail(`#10 unexpected state: ${JSON.stringify(state)}`);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  // 11. SCOPE_CLI=vim (invalid env) → same as #10 but via env path.
  //     active_cli='unknown', cli_source='env', one warning with the env path.
  {
    const dir = mkdtempSync(join(tmpdir(), 'co-mcp-11-'));
    try {
      const state = runDoctor(dir, [], { SCOPE_CLI: 'vim' });
      if (state._error) { fail(`#11 doctor crashed: ${state._error}`); }
      else if (state.active_cli === 'unknown'
          && state.cli_source === 'env'
          && Object.keys(state.playwright_mcp || {}).length === 0
          && Array.isArray(state.warnings)
          && state.warnings.length === 1
          && /SCOPE_CLI="vim"/.test(state.warnings[0])) {
        pass('SCOPE_CLI="vim" (invalid) → unknown sentinel, one warning via env path');
      } else {
        fail(`#11 unexpected state: ${JSON.stringify(state)}`);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  // 12. Pin the warnings[] entry format for the (default-CLI) Playwright MCP
  //     warning so any future text edit fails loudly instead of silently
  //     breaking downstream consumers that key off the prefix/structure.
  //     The format change (the original multi-CLI review) is a public
  //     contract; this regression test guards it.
  {
    const dir = mkdtempSync(join(tmpdir(), 'co-mcp-12-'));
    try {
      const state = runDoctor(dir, [], {});
      const mcpWarn = Array.isArray(state.warnings)
        ? state.warnings.find((w) => PLAYWRIGHT_RE.test(w))
        : null;
      if (!mcpWarn) {
        fail('#12 expected a Playwright MCP warning to pin its format');
      } else if (/^Playwright MCP tools not detected \(active CLI: claude\)\n→ /.test(mcpWarn)) {
        pass('warnings[] MCP entry format pinned (label + newline + arrow + hint)');
      } else {
        fail(`#12 unexpected warning format: ${JSON.stringify(mcpWarn)}`);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  const PLUGIN_KEY = 'playwright@claude-plugins-official';
  const PLUGIN_MCP = JSON.stringify({ playwright: { command: 'npx', args: ['@playwright/mcp@latest'] } });

  // 19. Enabled plugin whose .mcp.json is a BARE server map → detected.
  //     This is the exact shape the official Playwright plugin ships, and the
  //     case that regressed: doctor reported "not detected" on a machine where
  //     Playwright MCP was installed, enabled and working.
  {
    const dir = mkdtempSync(join(tmpdir(), 'co-mcp-19-'));
    const home = makePluginHome({ key: PLUGIN_KEY, enabled: true, mcpJson: PLUGIN_MCP });
    try {
      const state = runDoctor(dir, [], { CLAUDE_CONFIG_DIR: home });
      if (!expectWarn(state, '#19 enabled plugin')) {
        // already failed
      } else if (state.playwright_mcp?.claude === true
          && Array.isArray(state.warnings)
          && !state.warnings.some((w) => PLAYWRIGHT_RE.test(w))) {
        pass('enabled plugin with a bare-map .mcp.json → detected, no warning (#2752)');
      } else {
        fail(`#19 unexpected state: ${JSON.stringify(state)}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  }

  // 20. Installed but NOT enabled → still warns. The manifest is on disk and
  //     the .mcp.json is readable, but a disabled plugin registers no server;
  //     keying off installed_plugins.json alone would pass this wrongly.
  {
    const dir = mkdtempSync(join(tmpdir(), 'co-mcp-20-'));
    const home = makePluginHome({ key: PLUGIN_KEY, enabled: false, mcpJson: PLUGIN_MCP });
    try {
      const state = runDoctor(dir, [], { CLAUDE_CONFIG_DIR: home });
      if (!expectWarn(state, '#20 disabled plugin')) {
        // already failed
      } else if (state.playwright_mcp?.claude === false
          && Array.isArray(state.warnings)
          && state.warnings.some((w) => PLAYWRIGHT_RE.test(w))) {
        pass('installed but DISABLED plugin → still warns (installed !== enabled)');
      } else {
        fail(`#20 unexpected state: ${JSON.stringify(state)}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  }

  // 21. Enabled plugin that provides some OTHER MCP server → warns. Guards
  //     against "any enabled plugin with an .mcp.json counts".
  {
    const dir = mkdtempSync(join(tmpdir(), 'co-mcp-21-'));
    const home = makePluginHome({
      key: 'notion@some-marketplace',
      enabled: true,
      mcpJson: JSON.stringify({ notion: { command: 'npx', args: ['@notionhq/mcp'] } }),
    });
    try {
      const state = runDoctor(dir, [], { CLAUDE_CONFIG_DIR: home });
      if (!expectWarn(state, '#21 unrelated plugin')) {
        // already failed
      } else if (state.playwright_mcp?.claude === false
          && state.warnings.some((w) => PLAYWRIGHT_RE.test(w))) {
        pass('enabled plugin providing a non-Playwright server → still warns');
      } else {
        fail(`#21 unexpected state: ${JSON.stringify(state)}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  }

  // 22. Malformed plugin .mcp.json → reads as unconfigured, no crash. Matches
  //     how a malformed project config is already handled.
  {
    const dir = mkdtempSync(join(tmpdir(), 'co-mcp-22-'));
    const home = makePluginHome({ key: PLUGIN_KEY, enabled: true, mcpJson: '{ "playwright": { "command": [ }' });
    try {
      const state = runDoctor(dir, [], { CLAUDE_CONFIG_DIR: home });
      if (!expectWarn(state, '#22 malformed plugin .mcp.json')) {
        // already failed
      } else if (state.playwright_mcp?.claude === false
          && state.warnings.some((w) => PLAYWRIGHT_RE.test(w))) {
        pass('malformed plugin .mcp.json → unconfigured, doctor does not crash');
      } else {
        fail(`#22 unexpected state: ${JSON.stringify(state)}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  }

  // 23. Enabled plugin whose entry has NO .mcp.json at all → warns, no crash.
  //     Most plugins ship only skills/commands; the file is optional.
  {
    const dir = mkdtempSync(join(tmpdir(), 'co-mcp-23-'));
    const home = makePluginHome({ key: PLUGIN_KEY, enabled: true, mcpJson: null });
    try {
      const state = runDoctor(dir, [], { CLAUDE_CONFIG_DIR: home });
      if (!expectWarn(state, '#23 plugin without .mcp.json')) {
        // already failed
      } else if (state.playwright_mcp?.claude === false
          && state.warnings.some((w) => PLAYWRIGHT_RE.test(w))) {
        pass('enabled plugin with no .mcp.json → warns, no crash');
      } else {
        fail(`#23 unexpected state: ${JSON.stringify(state)}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  }

  // 24. The plugin scan is scoped to CLIs that declare `plugins: true`. With
  //     --cli codex the very same enabled Playwright plugin must NOT
  //     suppress the warning: Codex does not load Claude Code plugins.
  {
    const dir = mkdtempSync(join(tmpdir(), 'co-mcp-24-'));
    const home = makePluginHome({ key: PLUGIN_KEY, enabled: true, mcpJson: PLUGIN_MCP });
    try {
      const state = runDoctor(dir, ['--cli', 'codex'], { CLAUDE_CONFIG_DIR: home });
      if (!expectWarn(state, '#24 codex ignores claude plugins')) {
        // already failed
      } else if (Object.keys(state.playwright_mcp || {}).length === 0
          && state.warnings.some((w) => PLAYWRIGHT_RE.test(w) && /skipped for CLI: codex/i.test(w))) {
        pass('--cli codex ignores an enabled Claude Code plugin and reports its MCP check as unsupported');
      } else {
        fail(`#24 unexpected state: ${JSON.stringify(state)}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  }

  // 25. An empty config dir (no settings.json, no installed_plugins.json) is
  //     the default every other scenario runs under. Pin that it stays quiet
  //     and warns rather than throwing, so the isolation added for #2752
  //     cannot itself become a crash source on a machine with no plugins.
  {
    const dir = mkdtempSync(join(tmpdir(), 'co-mcp-25-'));
    const home = mkdtempSync(join(tmpdir(), 'co-mcp-emptyhome-'));
    try {
      const state = runDoctor(dir, [], { CLAUDE_CONFIG_DIR: home });
      if (!expectWarn(state, '#25 empty config dir')) {
        // already failed
      } else if (state.playwright_mcp?.claude === false
          && state.warnings.some((w) => PLAYWRIGHT_RE.test(w))) {
        pass('empty CLAUDE_CONFIG_DIR → warns cleanly, no crash');
      } else {
        fail(`#25 unexpected state: ${JSON.stringify(state)}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  }

} catch (e) {
  fail(`playwright-mcp-detection tests crashed: ${e.message}`);
} finally {
  rmSync(EMPTY_CONFIG_DIR, { recursive: true, force: true });
}
