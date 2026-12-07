#!/usr/bin/env node
/**
 * free-llm-api-provider CLI
 * ========================
 * Standalone LLM proxy with automatic fallback between free AI providers.
 * 
 * Self-contained - no external dependencies needed.
 * Replicates free-coding-models core functionality internally.
 */

const { spawn, execSync, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const os = require('os');

// Our internal modules
const { loadConfig, saveConfig, getApiKey, isProviderEnabled, addApiKey, setApiKey, getEnabledProviders, getProxySettings } = require('./config');
const { sources, MODELS, ENV_VAR_NAMES, TIER_ORDER, getModelsByTier, getModelsByProvider, getApiProviders } = require('./models');
const { startProxyServer, PROXY_PORT } = require('./proxy');
const { startDashboard } = require('./status-dashboard');
const { runHealthCheck, getHealthyProviders } = require('./health-checker');

// ============================================================================
// CONSTANTS
// ============================================================================
const APP_NAME = 'free-llm-api-provider';

function proxySettings() {
  return getProxySettings(loadConfig());
}

function proxyHostForClients(host) {
  return ['0.0.0.0', '::', '[::]'].includes(host) ? '127.0.0.1' : host;
}

function proxyBaseUrl() {
  const settings = proxySettings();
  return `http://${proxyHostForClients(settings.host)}:${settings.port}`;
}

// ============================================================================
// INTERACTIVE CONFIG WIZARD
// ============================================================================

/**
 * Interactive setup wizard - configure API keys for providers
 */
async function configWizard() {
  // readline is only needed here: creating it at module load kept stdin open
  // (and broke piping) even when the proxy was started.
  const readline = require('readline');
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  const question = prompt => new Promise(resolve => {
    rl.question(prompt, answer => resolve(answer.trim()));
  });

  console.log(`
╔══════════════════════════════════════════════════════════════╗
║     ${APP_NAME} - Configuration Wizard                      ║
╚══════════════════════════════════════════════════════════════╝

This wizard helps you configure API keys for free LLM providers.
You only need ONE key to get started. More providers = better failover.

Recommended (easiest to get started):
  1. Groq      - https://console.groq.com/keys (30 RPM, no CC)
  2. NVIDIA    - https://build.nvidia.com (40 RPM, no CC)
  3. Cerebras  - https://cloud.cerebras.ai (1M tokens/day, no CC)

Press Ctrl+C at any time to exit.
`);

  const config = loadConfig();
  const apiProviders = getApiProviders();
  
  // Show currently configured providers
  const configured = apiProviders.filter(p => getApiKey(config, p));
  if (configured.length > 0) {
    console.log('✅ Already configured providers:');
    for (const p of configured) {
      const key = getApiKey(config, p);
      const masked = key.substring(0, 4) + '...' + key.substring(key.length - 4);
      console.log(`   • ${sources[p]?.name || p}: ${masked}`);
    }
    console.log();
  }

  // Configure each provider
  for (const providerKey of apiProviders) {
    const provider = sources[providerKey];
    if (!provider) continue;
    
    const existingKey = getApiKey(config, providerKey);
    const envVar = ENV_VAR_NAMES[providerKey];
    
    console.log(`─`.repeat(60));
    console.log(`Provider: ${provider.name}`);
    console.log(`Website:  ${getSignupUrl(providerKey)}`);
    console.log(`Free tier: ${getFreeTierInfo(providerKey)}`);
    
    if (existingKey) {
      const masked = existingKey.substring(0, 4) + '...' + existingKey.substring(existingKey.length - 4);
      console.log(`Current:  ${masked}`);
      const change = await question('Update key? (y = replace, a = add another, N = skip): ');
      const action = change.toLowerCase();
      if (action === 'y') {
        const newKey = await question(`Enter new ${provider.name} API key (replaces the current one): `);
        if (newKey) {
          setApiKey(config, providerKey, newKey);
          console.log('✅ Key replaced');
        }
      } else if (action === 'a') {
        const newKey = await question(`Enter another ${provider.name} API key (keeps the current one): `);
        if (newKey) {
          addApiKey(config, providerKey, newKey);
          console.log('✅ Key added');
        }
      }
    } else {
      const hasEnv = envVar && process.env[envVar];
      if (hasEnv) {
        console.log(`✅ Found via environment variable ${envVar}`);
      } else {
        const key = await question(`Enter ${provider.name} API key (or press Enter to skip): `);
        if (key) {
          addApiKey(config, providerKey, key);
          console.log('✅ Key saved');
        } else {
          console.log('⏭️  Skipped');
        }
      }
    }
    console.log();
  }

  // Save config
  const result = saveConfig(config);
  if (result.success) {
    console.log('✅ Configuration saved to ~/.free-llm-api-provider.json');
  } else {
    console.error('❌ Failed to save config:', result.error);
  }
  
  const enabled = getEnabledProviders(config);
  console.log(`\n📊 ${enabled.length} provider(s) configured and enabled`);
  if (enabled.length === 0) {
    console.log('⚠️  No providers configured. Run free-llm-api-provider --config again.');
  }
  
  rl.close();
}

function getSignupUrl(providerKey) {
  const urls = {
    nvidia: 'https://build.nvidia.com',
    groq: 'https://console.groq.com/keys',
    cerebras: 'https://cloud.cerebras.ai',
    sambanova: 'https://cloud.sambanova.ai/apis',
    openrouter: 'https://openrouter.ai/keys',
    huggingface: 'https://huggingface.co/settings/tokens',
    replicate: 'https://replicate.com/account/api-tokens',
    deepinfra: 'https://deepinfra.com/login',
    fireworks: 'https://fireworks.ai',
    codestral: 'https://codestral.mistral.ai',
    hyperbolic: 'https://app.hyperbolic.ai/settings',
    scaleway: 'https://console.scaleway.com/iam/api-keys',
    googleai: 'https://aistudio.google.com/apikey',
    siliconflow: 'https://cloud.siliconflow.cn/account/ak',
    together: 'https://api.together.ai/settings/api-keys',
    cloudflare: 'https://dash.cloudflare.com',
    perplexity: 'https://www.perplexity.ai/settings/api',
    qwen: 'https://modelstudio.console.alibabacloud.com',
    zai: 'https://z.ai',
    iflow: 'https://platform.iflow.cn',
    chutes: 'https://chutes.ai',
    ovhcloud: 'https://endpoints.ai.cloud.ovh.net',
  };
  return urls[providerKey] || 'N/A';
}

function getFreeTierInfo(providerKey) {
  const info = {
    nvidia: '40 RPM (no credit card)',
    groq: '30-50 RPM (no credit card)',
    cerebras: '1M tokens/day (no credit card)',
    sambanova: 'Dev tier generous quota',
    openrouter: '50 req/day free, 1K/day with $10',
    huggingface: '~$0.10/month free credits',
    replicate: '6 req/min free',
    deepinfra: '200 concurrent requests',
    fireworks: '$1 free credits',
    codestral: '30 RPM, 2K/day',
    hyperbolic: '$1 free trial credits',
    scaleway: '1M free tokens',
    googleai: '14.4K req/day',
    siliconflow: '100 req/day + $1 credits',
    together: 'Credits/promos vary',
    cloudflare: '10K neurons/day',
    perplexity: '~50 RPM (tiered)',
    qwen: '1M tokens/model (90 days)',
    zai: 'Generous free quota',
    iflow: 'Free for individuals',
    chutes: 'Free community GPU',
    ovhcloud: '2 req/min/IP free, 400 RPM with key',
  };
  return info[providerKey] || 'See provider website';
}

// ============================================================================
// CONFIG DISPLAY
// ============================================================================

function showConfig() {
  const config = loadConfig();
  const enabled = getEnabledProviders(config);
  
  console.log(`
╔══════════════════════════════════════════════════════════════╗
║           ${APP_NAME} - Configuration                         ║
╚══════════════════════════════════════════════════════════════╝

Config file: ~/.free-llm-api-provider.json

Enabled providers: ${enabled.length}
`);

  if (enabled.length > 0) {
    console.log('Configured providers:');
    for (const key of enabled) {
      const provider = sources[key];
      const models = getModelsByProvider(key);
      const tierS = models.filter(m => m[2] === 'S+' || m[2] === 'S').length;
      console.log(`  • ${provider?.name || key} (${models.length} models, ${tierS} S-tier)`);
    }
  }
  
  console.log(`\nTotal models available: ${MODELS.length}`);
  console.log('Run --models to see all available models');
}

// ============================================================================
// MODEL DISPLAY
// ============================================================================

function showModels(filter) {
  let models = [...MODELS];
  
  // Filter by tier if specified
  if (filter?.tier) {
    models = models.filter(m => m[2] === filter.tier || m[2].startsWith(filter.tier));
  }
  
  // Filter by provider if specified
  if (filter?.provider) {
    models = models.filter(m => m[5] === filter.provider);
  }
  
  console.log(`
╔══════════════════════════════════════════════════════════════╗
║              Available Models (${models.length})                          ║
╚══════════════════════════════════════════════════════════════╝
`);

  // Group by tier
  const byTier = {};
  for (const model of models) {
    const tier = model[2];
    if (!byTier[tier]) byTier[tier] = [];
    byTier[tier].push(model);
  }
  
  for (const tier of TIER_ORDER) {
    if (!byTier[tier] || byTier[tier].length === 0) continue;
    console.log(`\n── ${tier} Tier (${byTier[tier].length} models) ──`);
    for (const [id, label, _, swe, ctx, provider] of byTier[tier].slice(0, 10)) {
      const pName = sources[provider]?.name || provider;
      console.log(`  ${label.padEnd(25)} | ${pName.padEnd(15)} | ${swe} | ${ctx}`);
    }
    if (byTier[tier].length > 10) {
      console.log(`  ... and ${byTier[tier].length - 10} more`);
    }
  }
}

// ============================================================================
// LITELLM CONFIG GENERATOR
// ============================================================================

function generateLitellmConfig() {
  const config = loadConfig();
  const enabled = getEnabledProviders(config);
  
  if (enabled.length === 0) {
    throw new Error('No providers configured. Run: free-llm-api-provider --config');
  }
  
  const modelList = [];
  
  // For each enabled provider, add their top models per tier
  for (const providerKey of enabled) {
    const provider = sources[providerKey];
    if (!provider || !provider.url) continue;
    
    const models = getModelsByProvider(providerKey);
    const tiers = ['S+', 'S', 'A+', 'A', 'A-', 'B+', 'B'];
    
    for (const tier of tiers) {
      const tierModels = models.filter(m => m[2] === tier);
      if (tierModels.length === 0) continue;
      
      // Pick first model of this tier
      const [modelId] = tierModels[0];
      
      modelList.push({
        model_name: `tier-${tier.toLowerCase().replace('+', 'plus')}`,
        litellm_params: {
          model: `${providerKey}/${modelId}`,
          api_key: `os.environ/${ENV_VAR_NAMES[providerKey] || providerKey.toUpperCase() + '_API_KEY'}`,
          api_base: provider.url.replace('/chat/completions', ''),
        }
      });
      
      // Also add as provider-specific model
      modelList.push({
        model_name: `${providerKey}/${modelId}`,
        litellm_params: {
          model: `${providerKey}/${modelId}`,
          api_key: `os.environ/${ENV_VAR_NAMES[providerKey] || providerKey.toUpperCase() + '_API_KEY'}`,
          api_base: provider.url.replace('/chat/completions', ''),
        }
      });
    }
  }
  
  return {
    general_settings: {
      master_key: proxySettings().apiKey,
      disable_spend_logs: true,
    },
    litellm_settings: {
      drop_params: true,
      request_timeout: 90,
      fallback_dict: buildFallbackDict(enabled),
    },
    model_list: modelList,
  };
}

function buildFallbackDict(enabledProviders) {
  // Build fallback chain: S+ -> S -> A+ -> A -> A- -> B+ -> B
  const fallbacks = {};
  const tiers = ['splus', 's', 'aplus', 'a', 'aminus', 'bplus', 'b'];
  
  for (let i = 0; i < tiers.length - 1; i++) {
    fallbacks[`tier-${tiers[i]}`] = [`tier-${tiers[i+1]}`];
  }
  
  return fallbacks;
}

function writeLitellmConfig() {
  const config = generateLitellmConfig();
  const configPath = path.join(__dirname, '..', 'litellm_proxy.yaml');
  
  let yaml = '';
  yaml += 'general_settings:\n';
  yaml += `  master_key: ${config.general_settings.master_key}\n`;
  yaml += '  disable_spend_logs: true\n';
  yaml += '\nlitellm_settings:\n';
  yaml += '  drop_params: true\n';
  yaml += '  request_timeout: 90\n';
  yaml += '\nmodel_list:\n';
  
  for (const model of config.model_list) {
    yaml += '- model_name: ' + model.model_name + '\n';
    yaml += '  litellm_params:\n';
    yaml += '    model: ' + model.litellm_params.model + '\n';
    yaml += '    api_key: ' + model.litellm_params.api_key + '\n';
    if (model.litellm_params.api_base) {
      yaml += '    api_base: ' + model.litellm_params.api_base + '\n';
    }
  }
  
  fs.writeFileSync(configPath, yaml);
  return configPath;
}

// ============================================================================
// PROXY MANAGEMENT (Node.js - No Docker)
// ============================================================================

let proxyServer = null;

function isPortInUse(port, host) {
  const net = require('net');
  return new Promise(resolve => {
    const server = net.createServer();
    server.once('error', () => resolve(true));
    server.once('listening', () => {
      server.close();
      resolve(false);
    });
    server.listen(port, host);
  });
}

async function startProxy() {
  console.log('🚀 Starting free-llm-api-provider proxy...');

  const settings = proxySettings();
  const config = loadConfig();
  const enabled = getEnabledProviders(config);

  if (enabled.length === 0) {
    console.log('❌ No providers configured.');
    console.log('   Run: free-llm-api-provider --config');
    return false;
  }

  if (await isPortInUse(settings.port, settings.host)) {
    console.log(`⚠️  Port ${settings.port} is already in use on ${settings.host}.`);
    console.log('   Stop it with `free-llm-api-provider --stop`, or choose another port with FLAP_PORT=<port>.');
    return false;
  }

  console.log(`📡 ${enabled.length} provider(s) configured:`);
  for (const key of enabled) {
    console.log(`   • ${sources[key]?.name || key}`);
  }

  // Start Node.js proxy server
  try {
    proxyServer = startProxyServer(settings.port, settings.host);
    console.log(`✅ Proxy started on ${proxyBaseUrl()}`);
    console.log(`🔑 API key: ${settings.apiKey}`);
    console.log('   Change them with FLAP_API_KEY / FLAP_PORT / FLAP_HOST or the "proxy" config section.');
    return true;
  } catch (err) {
    console.error('❌ Failed to start proxy:', err.message);
    return false;
  }
}

/**
 * Find the PIDs LISTENING on a TCP port. Deliberately ignores established
 * connections to that port (the IDE clients) so `stop` never kills them.
 */
function findListeningPids(port) {
  if (process.platform === 'win32') {
    let out = '';
    try {
      out = execSync('netstat -ano -p tcp', { encoding: 'utf8' });
    } catch {
      return [];
    }
    const portOf = address => {
      const idx = address.lastIndexOf(':');
      return idx === -1 ? NaN : parseInt(address.slice(idx + 1), 10);
    };
    const pids = new Set();
    for (const line of out.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 5 || !/^TCP/i.test(parts[0])) continue;
      if (portOf(parts[1]) !== port) continue;
      const state = (parts[3] || '').toUpperCase();
      const isListener = state.includes('LISTEN') || state.includes('ESCUCH') || portOf(parts[2]) === 0;
      if (!isListener) continue;
      if (/^\d+$/.test(parts[4])) pids.add(parts[4]);
    }
    return [...pids];
  }

  try {
    const out = execSync(`lsof -tiTCP:${port} -sTCP:LISTEN`, { encoding: 'utf8' });
    return out.split(/\s+/).filter(pid => /^\d+$/.test(pid));
  } catch {
    return [];
  }
}

async function stopProxy() {
  console.log('🛑 Stopping free-llm-api-provider proxy...');

  if (proxyServer) {
    proxyServer.close(() => {
      console.log('✅ Proxy stopped');
    });
    proxyServer = null;
  } else {
    // Kill only the process LISTENING on the configured port, never the clients
    // connected to it (the IDE holding a connection to the proxy).
    const port = proxySettings().port;
    const pids = findListeningPids(port);
    if (pids.length === 0) {
      console.log(`ℹ️  No proxy listening on port ${port}`);
      return false;
    }
    let killed = 0;
    for (const pid of pids) {
      try {
        if (process.platform === 'win32') {
          execFileSync('taskkill', ['/F', '/PID', pid], { stdio: 'ignore' });
        } else {
          process.kill(parseInt(pid, 10), 'SIGKILL');
        }
        killed++;
      } catch {
        // Process may have exited between the scan and the kill
      }
    }
    if (killed === 0) {
      console.log(`⚠️  Could not stop the process listening on port ${port}`);
      return false;
    }
    console.log('✅ Proxy stopped');
  }

  return true;
}

function checkHealth() {
  return new Promise(resolve => {
    const req = http.get(`${proxyBaseUrl()}/health`, { agent: false }, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          req.destroy();
          resolve(json);
        } catch {
          req.destroy();
          resolve(null);
        }
      });
    });
    req.on('error', () => {
      req.destroy();
      resolve(null);
    });
    req.setTimeout(3000, () => {
      req.destroy();
      resolve(null);
    });
  });
}

function showLogs() {
  console.log('📋 Proxy logs: Console output (Ctrl+C to exit)...');
  console.log('   The proxy runs in the foreground. Press Ctrl+C to stop.');
}

// ============================================================================
// FIABLE MODE - 10s reliability analysis
// ============================================================================

async function runFiableMode() {
  console.log('\n⚡ Analyzing providers for reliability (10 seconds)...\n');
  
  const config = loadConfig();
  const enabled = getEnabledProviders(config);
  
  if (enabled.length === 0) {
    console.log('❌ No providers configured. Run: free-llm-api-provider --config');
    return;
  }
  
  // Run health check to get initial data
  await runHealthCheck(config);
  
  const startTime = Date.now();
  const analysisDuration = 10000;
  
  // Wait for analysis duration, re-checking every 2 seconds
  const checks = [];
  while (Date.now() - startTime < analysisDuration) {
    await runHealthCheck(config);
    checks.push(Date.now());
    const remaining = Math.max(0, analysisDuration - (Date.now() - startTime));
    if (remaining > 0) {
      await new Promise(resolve => setTimeout(resolve, Math.min(2000, remaining)));
    }
  }
  
  // Get final results
  const providers = getHealthyProviders();
  
  if (providers.length === 0 || providers[0].score === 0) {
    console.log('❌ No reliable provider found');
    return;
  }
  
  const best = providers[0];
  const provider = sources[best.key];
  
  console.log('\n✅ Most reliable provider:');
  console.log(`   ${provider?.name || best.key}`);
  console.log(`   Score: ${best.score}/100`);
  console.log(`   Avg Latency: ${best.avgLatency > 0 ? Math.round(best.avgLatency) + 'ms' : 'N/A'}`);
  console.log(`   Status: ${best.status === 'up' ? '✅ UP' : '❌ ' + best.status}`);
  console.log(`   Best Model: ${best.bestModel || 'Unknown'}`);
  console.log();
  
  // Show top 5
  console.log('Top 5 providers:');
  for (let i = 0; i < Math.min(5, providers.length); i++) {
    const p = providers[i];
    const src = sources[p.key];
    console.log(`  ${i + 1}. ${src?.name || p.key} - Score: ${p.score}, Latency: ${p.avgLatency > 0 ? Math.round(p.avgLatency) + 'ms' : 'N/A'}, Status: ${p.status}`);
  }
  console.log();
}

// ============================================================================
// OPENCODE CONFIG INTEGRATION
// ============================================================================

function findOpencodeConfig() {
  const homedir = os.homedir();
  const configDir = path.join(homedir, '.config', 'opencode');
  const candidates = [
    path.join(configDir, 'opencode.json'),
    path.join(configDir, 'opencode.jsonc'),
    path.join(homedir, '.opencode', 'config.json'),
    path.join(homedir, '.opencode', 'config.jsonc'),
  ];
  if (process.platform === 'win32' && process.env.APPDATA) {
    candidates.push(
      path.join(process.env.APPDATA, 'opencode', 'opencode.json'),
      path.join(process.env.APPDATA, 'opencode', 'opencode.jsonc'),
      path.join(process.env.APPDATA, 'opencode', 'config.json'),
    );
  }
  candidates.push(path.join(homedir, 'opencode.json'), path.join(homedir, 'opencode.jsonc'));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }

  // Default target when nothing exists yet
  return path.join(configDir, 'opencode.json');
}

async function addOpencodeConfig() {
  console.log('🔧 Configuring OpenCode integration...\n');

  const configPath = findOpencodeConfig();
  const configDir = path.dirname(configPath);

  // Read existing config first. OpenCode accepts JSONC (comments), which
  // JSON.parse rejects; never overwrite a file we could not read.
  let opencodeConfig = {};
  if (fs.existsSync(configPath)) {
    const content = fs.readFileSync(configPath, 'utf8');
    try {
      opencodeConfig = content.trim() ? JSON.parse(content) : {};
      console.log(`📄 Found existing config: ${configPath}`);
    } catch (err) {
      console.error(`❌ Could not parse ${configPath} as JSON: ${err.message}`);
      console.error('   It may contain comments (JSONC) or another syntax error.');
      console.error('   Nothing was written. Fix or move that file, then run this command again.');
      return false;
    }
  } else {
    console.log(`📄 Creating new config: ${configPath}`);
  }

  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
  }

  const settings = proxySettings();
  
  // Ensure $schema exists
  if (!opencodeConfig.$schema) {
    opencodeConfig.$schema = "https://opencode.ai/config.json";
  }
  
  // Ensure provider section exists
  if (!opencodeConfig.provider) {
    opencodeConfig.provider = {};
  }
  
  // Add our provider
  opencodeConfig.provider.flap = {
    npm: "@ai-sdk/openai-compatible",
    name: "free-llm-api-provider",
    options: {
      baseURL: `${proxyBaseUrl()}/v1`,
      apiKey: settings.apiKey
    },
    models: {
      "tier-splus": {
        name: "S+ Tier (Elite)",
        limit: { context: 256000, output: 8192 }
      },
      "tier-s": {
        name: "S Tier (Excellent)",
        limit: { context: 256000, output: 8192 }
      },
      "tier-aplus": {
        name: "A+ Tier (Very Capable)",
        limit: { context: 131000, output: 8192 }
      },
      "tier-a": {
        name: "A Tier (Solid)",
        limit: { context: 128000, output: 8192 }
      },
      "tier-aminus": {
        name: "A- Tier (Decent)",
        limit: { context: 128000, output: 4096 }
      },
      "tier-bplus": {
        name: "B+ Tier (Capable)",
        limit: { context: 64000, output: 4096 }
      },
      "tier-b": {
        name: "B Tier (Entry)",
        limit: { context: 32000, output: 4096 }
      },
      "tier-c": {
        name: "C Tier (Basic)",
        limit: { context: 8000, output: 2048 }
      }
    }
  };
  
  // Write config back
  fs.writeFileSync(configPath, JSON.stringify(opencodeConfig, null, 2));
  
  console.log('✅ Provider added to OpenCode config!');
  console.log(`   File: ${configPath}`);
  console.log('');
  console.log('Next steps:');
  console.log('  1. Restart OpenCode completely');
  console.log('  2. Run /connect');
  console.log('  3. Select "flap" provider');
  console.log('  4. Choose your tier (e.g., tier-b)');
  console.log('');
  console.log('Note: Existing providers in config are preserved.');
  return true;
}

// ============================================================================
// MAIN
// ============================================================================

async function main() {
  const args = process.argv.slice(2);
  const firstArg = args[0]?.toLowerCase();
  
  // --help
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`
${APP_NAME} - Local LLM proxy with automatic fallback

Usage:
  free-llm-api-provider              Start the proxy (default)
  free-llm-api-provider start        Start the proxy
  free-llm-api-provider --config          Configure API keys (interactive wizard)
  free-llm-api-provider config            Alias for --config
  free-llm-api-provider --opencode-config Add provider to OpenCode config
  free-llm-api-provider opencode-config   Alias for --opencode-config
  free-llm-api-provider --status          Real-time provider health dashboard
  free-llm-api-provider status            Alias for --status
  free-llm-api-provider --fiable          10s reliability analysis (best provider)
  free-llm-api-provider fiable            Alias for --fiable
  free-llm-api-provider stop              Stop the proxy
  free-llm-api-provider --stop            Alias for stop
  free-llm-api-provider restart           Restart the proxy
  free-llm-api-provider --restart         Alias for restart
  free-llm-api-provider --logs            Show logs
  free-llm-api-provider logs              Alias for --logs
  free-llm-api-provider --test            Test connection
  free-llm-api-provider test              Alias for --test
  free-llm-api-provider --show            Show configuration
  free-llm-api-provider show              Alias for --show
  free-llm-api-provider --models          List all available models
  free-llm-api-provider models            Alias for --models
  free-llm-api-provider --models --tier S+   List S+ tier models
  free-llm-api-provider --models --provider groq   List Groq models

Shortcuts (flap alias):
  flap status                        Same as free-llm-api-provider --status
  flap test                          Same as free-llm-api-provider --test
  flap stop                          Same as free-llm-api-provider stop
  flap restart                       Same as free-llm-api-provider restart

Environment Variables:
  Provider keys: NVIDIA_API_KEY, GROQ_API_KEY, OPENROUTER_API_KEY, etc.
  Proxy:         FLAP_API_KEY (client key), FLAP_PORT, FLAP_HOST, FLAP_CORS_ORIGIN,
                 FLAP_TIMEOUT_MS (default 60000)
  Cloudflare:    CLOUDFLARE_ACCOUNT_ID (required to route to Cloudflare)

Current settings:
  API key: ${proxySettings().apiKey}
  Host:    ${proxySettings().host}
  Port:    ${proxySettings().port}
  URL:     ${proxyBaseUrl()}/v1

Change them with the environment variables above or the "proxy" section of
~/.free-llm-api-provider.json: { "proxy": { "apiKey": "...", "port": 4000, "host": "127.0.0.1" } }
`);
    process.exit(0);
  }
  
  // --config
  if (args.includes('--config')) {
    await configWizard();
    process.exit(0);
  }
  
  // --show
  if (args.includes('--show')) {
    showConfig();
    process.exit(0);
  }
  
  // --status / status (real-time health dashboard) - stays open
  if (args.includes('--status') || firstArg === 'status') {
    await startDashboard();
    return;
  }
  
  // --fiable / fiable (10s reliability analysis)
  if (args.includes('--fiable') || firstArg === 'fiable') {
    await runFiableMode();
    process.exit(0);
  }
  
  // --models / models
  if (args.includes('--models') || firstArg === 'models') {
    const tierIdx = args.indexOf('--tier');
    const providerIdx = args.indexOf('--provider');
    const filter = {};
    if (tierIdx !== -1 && args[tierIdx + 1]) filter.tier = args[tierIdx + 1];
    if (providerIdx !== -1 && args[providerIdx + 1]) filter.provider = args[providerIdx + 1];
    showModels(filter);
    process.exit(0);
  }
  
  // --stop / stop
  if (args.includes('--stop') || firstArg === 'stop') {
    await stopProxy();
    process.exit(0);
  }
  
  // --restart / restart
  if (args.includes('--restart') || firstArg === 'restart') {
    await stopProxy();
    await startProxy();
    return;
  }
  
  // --logs / logs
  if (args.includes('--logs') || firstArg === 'logs') {
    showLogs();
    process.exit(0);
  }
  
  // --test / test
  if (args.includes('--test') || firstArg === 'test') {
    const health = await checkHealth();
    if (health) {
      console.log('✅ Proxy is healthy');
      console.log(`   Endpoints: ${health.healthy_endpoints?.length || 0}`);
    } else {
      console.log('❌ Proxy not responding');
      console.log('   Run: free-llm-api-provider');
    }
    process.exit(0);
  }
  
  // --show / show
  if (args.includes('--show') || firstArg === 'show') {
    showConfig();
    process.exit(0);
  }
  
  // --config / config
  if (args.includes('--config') || firstArg === 'config') {
    await configWizard();
    process.exit(0);
  }
  
  // --opencode-config / opencode-config
  if (args.includes('--opencode-config') || firstArg === 'opencode-config') {
    const ok = await addOpencodeConfig();
    process.exit(ok ? 0 : 1);
  }
  
  // Default: start proxy (no args or "start")
  if (args.length === 0 || firstArg === 'start') {
    const config = loadConfig();
    const enabled = getEnabledProviders(config);
    
    if (enabled.length === 0) {
      console.log(`
❌ No API keys configured.

Run the configuration wizard first:
  free-llm-api-provider --config

Or set environment variables:
  export GROQ_API_KEY=your_key_here
  export NVIDIA_API_KEY=your_key_here
`);
      process.exit(1);
    }
    
    const health = await checkHealth();
    if (health) {
      const settings = proxySettings();
      console.log(`✅ ${APP_NAME} is already running on port ${settings.port}`);
      console.log(`   Health: ${health.healthy_endpoints?.length || 0} endpoints`);
      console.log();
      console.log(`🔑 API Key: ${settings.apiKey}`);
      console.log(`🌐 Endpoint: ${proxyBaseUrl()}/v1`);
      process.exit(0);
    } else {
      await startProxy();
    }
    return;
  }
  
  // Unknown command
  console.log(`❌ Unknown command: ${args.join(' ')}`);
  console.log('Run free-llm-api-provider --help for usage');
  process.exit(1);
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
