// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * MCP Server Catalog
 *
 * Curated registry of prepackaged MCP servers that can be toggled on/off
 * per agent. Each entry describes the server, what tools it provides,
 * the install command, and any required environment variables.
 */

export type MCPAuthType = 'composio' | 'api_key' | 'none'

export interface MCPCatalogEntry {
  /** Unique slug used as the key in config.json mcpServers */
  id: string
  name: string
  description: string
  category: MCPCategory
  /** npm package to run via npx */
  package: string
  /** Default args passed after the package name */
  defaultArgs: string[]
  /** Environment variables the server requires (key -> description) */
  requiredEnv: Record<string, string>
  /** Optional environment variables */
  optionalEnv?: Record<string, string>
  /** Human-readable list of tools this server provides */
  providedTools: string[]
  /** Icon emoji for the UI */
  icon: string
  /** Whether this server works in cloud sandboxes (some need local access) */
  cloudCompatible: boolean
  /**
   * Whether this package ships inside the desktop app bundle's
   * `resources/mcp-packages` (`PREINSTALLED_MCP_PACKAGES` in
   * `apps/desktop/scripts/bundle-api.mjs`) so it starts without an install.
   * The cloud runtime image pre-installs nothing (SHO-649) — a catalog server
   * there installs into the workspace `.mcp-packages` cache on first connect.
   * Never set this for a package nothing bundles: the flag is what keeps the
   * desktop bundle list and this catalog honest (SHO-653). */
  preinstalled?: boolean
  /** Auth type: 'composio' for managed OAuth, 'api_key' for user-provided keys, 'none' for no auth */
  authType?: MCPAuthType
  /** Composio toolkit slug (e.g. 'google_calendar', 'gmail') — only used when authType is 'composio' */
  composioToolkit?: string
}

export type MCPCategory =
  | 'browse'
  | 'code'
  | 'data'
  | 'communication'
  | 'productivity'
  | 'finance'
  | 'search'
  | 'monitoring'
  | 'files'
  | 'travel'
  | 'system'

export const MCP_CATEGORIES: Record<MCPCategory, { label: string; icon: string }> = {
  browse: { label: 'Browse & Scrape', icon: '🌐' },
  code: { label: 'Code & Dev', icon: '💻' },
  data: { label: 'Data & Databases', icon: '🗄️' },
  communication: { label: 'Communication', icon: '💬' },
  productivity: { label: 'Productivity', icon: '📋' },
  finance: { label: 'Finance', icon: '💳' },
  search: { label: 'AI & Search', icon: '🔍' },
  monitoring: { label: 'Monitoring', icon: '📊' },
  files: { label: 'Files & Storage', icon: '📁' },
  travel: { label: 'Travel & Booking', icon: '✈️' },
  system: { label: 'System & Desktop', icon: '🖥️' },
}

export const MCP_CATALOG: MCPCatalogEntry[] = [
  {
    id: 'playwright',
    name: 'Playwright Browser',
    description: 'Full browser automation — navigate pages, click elements, fill forms, take screenshots, and scrape dynamic content. In local mode, connects to the Playwright browser extension for real-browser control.',
    category: 'browse',
    package: '@playwright/mcp@latest',
    defaultArgs: [],
    requiredEnv: {},
    optionalEnv: {
      PLAYWRIGHT_MCP_EXTENSION_TOKEN: 'Playwright browser extension token (for --extension mode in local/desktop). Get this from the Playwright MCP extension in your browser.',
    },
    providedTools: ['browser_navigate', 'browser_click', 'browser_fill', 'browser_screenshot', 'browser_evaluate'],
    icon: '🎭',
    cloudCompatible: true,
  },
  {
    id: 'sqlite',
    name: 'SQLite',
    description: 'Local SQLite database operations — create databases, run queries, manage schemas.',
    category: 'data',
    package: 'mcp-server-sqlite@latest',
    defaultArgs: [],
    requiredEnv: {},
    optionalEnv: {
      SQLITE_DB_PATH: 'Path to SQLite database file (default: creates in workspace)',
    },
    providedTools: ['sqlite_query', 'sqlite_execute', 'sqlite_list_tables', 'sqlite_describe_table'],
    icon: '💾',
    cloudCompatible: true,
  },
  {
    id: 'mongodb',
    name: 'MongoDB',
    description: 'Query and manage MongoDB databases — run queries, list collections, aggregate data, and manage indexes.',
    category: 'data',
    package: 'mongodb-mcp-server@latest',
    defaultArgs: [],
    requiredEnv: {
      MDB_MCP_CONNECTION_STRING: 'MongoDB connection string (e.g. mongodb+srv://user:pass@cluster.mongodb.net/db)',
    },
    providedTools: ['mongodb_find', 'mongodb_aggregate', 'mongodb_list_collections', 'mongodb_insert', 'mongodb_update', 'mongodb_delete'],
    icon: '🍃',
    cloudCompatible: true,
  },
  {
    id: 'discourse',
    name: 'Discourse',
    description: 'Interact with Discourse forums — search topics, read posts, list categories, tags, and users.',
    category: 'communication',
    package: '@discourse/mcp@latest',
    defaultArgs: [],
    requiredEnv: {},
    optionalEnv: {
      DISCOURSE_SITE: 'Discourse site URL (e.g. https://forum.example.com)',
    },
    providedTools: ['discourse_search', 'discourse_read_topic', 'discourse_read_post', 'discourse_get_user', 'discourse_filter_topics', 'discourse_select_site'],
    icon: '💬',
    cloudCompatible: true,
  },
  {
    id: 'stripe',
    name: 'Stripe',
    description: 'Manage Stripe payments — customers, invoices, subscriptions, and payment intents.',
    category: 'finance',
    package: 'mcp-server-stripe@latest',
    defaultArgs: [],
    requiredEnv: {
      STRIPE_SECRET_KEY: 'Stripe secret API key (sk_...)',
    },
    providedTools: ['stripe_list_customers', 'stripe_create_invoice', 'stripe_get_balance', 'stripe_list_payments'],
    icon: '💳',
    cloudCompatible: true,
  },
  {
    id: 'exa',
    name: 'Exa Search',
    description: 'Semantic web search powered by Exa — find content by meaning, not just keywords.',
    category: 'search',
    package: 'exa-mcp-server@latest',
    defaultArgs: [],
    requiredEnv: {
      EXA_API_KEY: 'Exa API key (exa.ai)',
    },
    providedTools: ['exa_search', 'exa_find_similar', 'exa_get_contents'],
    icon: '🔮',
    cloudCompatible: true,
  },
  {
    id: 'sentry',
    name: 'Sentry',
    description: 'Monitor application errors — list issues, get event details, manage alerts.',
    category: 'monitoring',
    package: '@sentry/mcp-server@latest',
    defaultArgs: [],
    requiredEnv: {
      SENTRY_AUTH_TOKEN: 'Sentry authentication token',
      SENTRY_ORG: 'Sentry organization slug',
    },
    providedTools: ['sentry_list_issues', 'sentry_get_issue', 'sentry_list_projects', 'sentry_search_events'],
    icon: '🔴',
    cloudCompatible: true,
  },
  {
    id: 'airbnb',
    name: 'Airbnb',
    description: 'Search Airbnb listings by location, dates, guests, and price range. Get detailed property info including amenities, photos, and policies.',
    category: 'travel',
    package: '@openbnb/mcp-server-airbnb@latest',
    defaultArgs: ['--ignore-robots-txt'],
    requiredEnv: {},
    providedTools: ['airbnb_search', 'airbnb_listing_details'],
    icon: '🏠',
    cloudCompatible: true,
  },
  {
    id: 'filesystem',
    name: 'Filesystem',
    description: 'Read and write files on the host system. Useful for agents that manage local documents or configs.',
    category: 'files',
    package: '@modelcontextprotocol/server-filesystem@latest',
    defaultArgs: [],
    requiredEnv: {},
    optionalEnv: {
      ALLOWED_DIRECTORIES: 'Comma-separated list of allowed directory paths',
    },
    providedTools: ['fs_read_file', 'fs_write_file', 'fs_list_directory', 'fs_search_files'],
    icon: '📂',
    cloudCompatible: false,
  },
  {
    id: 'computer-use',
    name: 'Computer Control (Desktop)',
    description:
      'Gives the agent control of this computer — mouse, keyboard, and full-screen screenshots. ' +
      'Desktop-only. The agent can see and click anything you can. Treat this like handing over your keyboard; ' +
      'review actions in `strict` or `balanced` security mode.',
    category: 'system',
    package: 'computer-use-mcp@latest',
    defaultArgs: [],
    requiredEnv: {},
    providedTools: ['computer'],
    icon: '🖱️',
    cloudCompatible: false,
    preinstalled: true,
  },
]

/** Look up a catalog entry by ID */
export function getCatalogEntry(id: string): MCPCatalogEntry | undefined {
  return MCP_CATALOG.find((e) => e.id === id)
}

/** Get all catalog entries marked for pre-installation */
export function getPreinstalledPackages(): MCPCatalogEntry[] {
  return MCP_CATALOG.filter((e) => e.preinstalled)
}

/** Check if a server ID is in the preinstalled whitelist */
export function isPreinstalledMcpId(id: string): boolean {
  return MCP_CATALOG.some((e) => e.id === id && e.preinstalled === true)
}

/**
 * In local mode any MCP server is allowed (the user controls their own machine).
 * In cloud mode all catalog entries are allowed (each installs into the
 * workspace-local .mcp-packages/ cache on first connect and is cached via S3
 * for fast cold starts — the image ships no MCP servers since SHO-649).
 * Non-catalog arbitrary packages are still blocked unless the project
 * explicitly allows them via allowedMcpPackages.
 *
 * Catalog entries marked `cloudCompatible: false` are hard-blocked outside
 * `SHOGO_LOCAL_MODE` — they require host-level access (filesystem, OS APIs,
 * GUI) that cloud sandboxes cannot provide.
 */
export function isMcpServerAllowed(id: string): boolean {
  const entry = getCatalogEntry(id)
  const isLocal = process.env.SHOGO_LOCAL_MODE === 'true'
  if (entry && entry.cloudCompatible === false && !isLocal) {
    return false
  }
  if (isLocal) return true
  return isCatalogEntry(id)
}

/** Check if a server ID exists anywhere in the catalog (preinstalled or not) */
export function isCatalogEntry(id: string): boolean {
  return MCP_CATALOG.some((e) => e.id === id)
}

/**
 * Names agents pass to `connect` that are already built into the runtime.
 * Connecting them as MCP servers always fails the catalog check; point at the
 * real tools instead of a bare "not in the catalog" error.
 */
export function builtinCapabilityRefusal(name: string): string | undefined {
  const key = name.trim().toLowerCase()
  if (key === 'filesystem' || key === 'file-system' || key === 'files') {
    return `"${name}" is built in. Use read_file, write_file, and edit_file for files in the workspace. Do not connect a filesystem server.`
  }
  // No npm fetch server is worth shipping (SHO-653: `mcp-fetch-node` is an HTTP
  // demo server that never answers MCP, and the official fetch server is
  // Python-only), and the built-in `web` tool already returns a page as
  // markdown. Workspaces that enabled the old catalog entry hit this instead
  // of `MCP error -32000: Connection closed`.
  if (key === 'fetch' || key === 'web-fetch' || key === 'web_fetch' || key === 'webfetch' || key === 'web fetch') {
    return `"${name}" is built in. Use the web tool to fetch a URL as markdown. Do not connect a fetch server.`
  }
  if (key === 'computer-use' || key === 'computer_use' || key === 'computeruse') {
    return `"${name}" is built in. Use exec for shell commands. Do not connect a computer-use server.`
  }
  return undefined
}

/** Get the preinstalled catalog entry for a server ID, or undefined if not whitelisted */
export function getPreinstalledEntry(id: string): MCPCatalogEntry | undefined {
  return MCP_CATALOG.find((e) => e.id === id && e.preinstalled === true)
}

/** Get catalog entries filtered by category */
export function getCatalogByCategory(category: MCPCategory): MCPCatalogEntry[] {
  return MCP_CATALOG.filter((e) => e.category === category)
}
