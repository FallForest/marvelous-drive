import { isShareState, isTrashDeletedWithin } from './state.js';

/** Directory pages and the small, shared navigation caches. No DOM or session state. */
export const NODE_PAGE_SIZE = 100;
export const SEARCH_PAGE_SIZE = 50;
const CACHE_MS = 30_000;

export function nodePagePath(route, { sortKey = 'name', sortDir = 'asc', offset = 0, limit = NODE_PAGE_SIZE, workspaceId = null } = {}) {
  const params = new URLSearchParams({ limit: String(limit), offset: String(offset), sort: sortKey, direction: sortDir });
  if (workspaceId) params.set('workspace', workspaceId);
  if (route.name === 'trash') {
    params.set('trash', '1');
    // The recycle bin's filter is server state: sending it with every page is
    // what keeps "load more" on the same filtered set instead of falling back
    // to the unfiltered trash. A bare /trash sends none of these parameters.
    const term = String(route.query == null ? '' : route.query).trim();
    if (term) params.set('q', term);
    if (route.kind === 'file' || route.kind === 'folder') params.set('kind', route.kind);
    // Deletion-time presets are a closed set; anything else is no filter, so a
    // stale route object cannot ask the server a question it will reject.
    if (isTrashDeletedWithin(route.deletedWithin)) params.set('deletedWithin', route.deletedWithin);
  } else if (route.name === 'starred') params.set('starred', '1');
  else params.set('parentId', route.folderId || 'root');
  return '/nodes?' + params;
}

/** One page of /search, carrying the route's filters plus paging. */
function searchPagePath(route, { limit = SEARCH_PAGE_SIZE, offset = 0, workspaceId = null } = {}) {
  const params = new URLSearchParams({ q: route.query || '' });
  if (workspaceId) params.set('workspace', workspaceId);
  if (route.folderId) params.set('folderId', route.folderId);
  if (route.kind) params.set('kind', route.kind);
  if (route.updatedAfter) params.set('updatedAfter', route.updatedAfter);
  if (route.scope) params.set('scope', route.scope);
  params.set('limit', String(limit));
  params.set('offset', String(offset));
  return '/search?' + params;
}

/**
 * One page of the owner's link list, filtered by the route.
 *
 * The filter travels with every page request, not only the first: "继续加载"
 * and the refresh after a revoke must stay on the same narrowed set, or a
 * filtered list would silently append unfiltered rows. Values outside the closed
 * state list and an empty term are omitted, so a bare /shares asks exactly the
 * question it asked before the filters existed.
 */
export function sharesPagePath(route, { limit = 50, offset = 0 } = {}) {
  const params = new URLSearchParams();
  const term = String((route && route.query) || '').trim();
  if (term) params.set('q', term);
  if (isShareState(route && route.state)) params.set('state', route.state);
  params.set('limit', String(limit));
  params.set('offset', String(offset));
  return '/shares?' + params;
}

/** A search is worth a request only when it names something to look for. */
function hasSearchFilters(route) {
  return Boolean(route && (route.query || route.folderId || route.kind || route.updatedAfter));
}

/** One cache per signed-in session. clear() also invalidates in-flight cache fills. */
export function createRouteData(api, now = Date.now) {
  let generation = 0;
  let folders = null;
  let foldersWorkspaceKey = '';
  let stats = null;
  const cached = (entry, fetcher, save) => {
    if (entry && (entry.pending || now() - entry.at < CACHE_MS)) return entry.value;
    const ticket = generation;
    const next = { at: now(), pending: true, value: null };
    next.value = fetcher().then((value) => {
      next.pending = false;
      next.at = now();
      return value;
    }, (error) => {
      if (ticket === generation) save(null);
      throw error;
    });
    save(next);
    return next.value;
  };
  const loadFolders = (workspaceId = null) => {
    const key = workspaceId || '';
    if (foldersWorkspaceKey !== key) {
      foldersWorkspaceKey = key;
      folders = null;
    }
    const query = workspaceId ? '/nodes?kind=folder&workspace=' + encodeURIComponent(workspaceId) : '/nodes?kind=folder';
    return cached(folders, () => api.get(query).then((payload) => payload.nodes || []), (value) => { folders = value; });
  };
  const loadStats = () => cached(stats, () => api.get('/storage/stats').then((payload) => payload.stats || null), (value) => { stats = value; });
  const clear = () => { generation += 1; folders = null; foldersWorkspaceKey = ''; stats = null; };

  async function page(route, options = {}) {
    if (route.name === 'search') {
      // Scope alone narrows nothing; opening the empty search form is local.
      return hasSearchFilters(route) ? api.get(searchPagePath(route, options)) : { results: [] };
    }
    return api.get(nodePagePath(route, options));
  }

  // Mutations must refresh the whole explored window, not just the first page.
  // Keep the final response's cursor so "load more" starts after that window.
  async function loadRows(route, options) {
    const ticket = generation;
    const field = route.name === 'search' ? 'results' : 'nodes';
    let offset = Number(options.offset) || 0;
    let payload = await page(route, options);
    if (!options.count || !payload.hasMore) return payload;
    const rows = [...(payload[field] || [])];
    while (payload.hasMore && ticket === generation && (!options.isCurrent || options.isCurrent())) {
      const next = Number(payload.offset) + Number(payload.limit);
      if (!(next > offset && next < options.count)) break;
      offset = next;
      payload = await page(route, { ...options, offset });
      rows.push(...(payload[field] || []));
    }
    // Rows can cross a page boundary during a concurrent rename or move.
    return { ...payload, [field]: mergeNavigationNodes([], rows) };
  }

  async function load(route, options = {}) {
    if (options.force) clear();
    const [payload, tree, usage] = await Promise.all([
      loadRows(route, options),
      loadFolders(options.workspaceId || null),
      loadStats().catch(() => null),
    ]);
    let navigation = tree;
    // A member can open an authorized folder outside their personal tree.
    // Detail supplies the breadcrumb without downloading the workspace's files.
    if (route.name === 'drive' && route.folderId && !tree.some((node) => node.id === route.folderId)) {
      const detail = await api.get('/nodes/' + encodeURIComponent(route.folderId));
      const path = detail.node.path || [];
      const ancestors = path.map((node, index) => ({ ...node, parentId: index ? path[index - 1].id : null }));
      navigation = tree.concat(ancestors, detail.node);
    }
    return { payload, folders: navigation, stats: usage };
  }

  return { load, page, clear };
}

/** Shared folders stay navigable; unloaded files never become visible rows. */
export function mergeNavigationNodes(folders, rows) {
  return [...new Map([...(folders || []), ...(rows || [])].map((node) => [node.id, node])).values()];
}
