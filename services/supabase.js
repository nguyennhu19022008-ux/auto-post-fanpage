const { createClient } = require('@supabase/supabase-js');
const fs = require('fs');
const path = require('path');

const supabaseUrl = process.env.SUPABASE_URL || '';
const supabaseKey = process.env.SUPABASE_KEY || process.env.SUPABASE_ANON_KEY || '';

let supabase = null;
if (supabaseUrl && supabaseKey) {
  supabase = createClient(supabaseUrl, supabaseKey, {
    auth: { persistSession: false }
  });
  console.log('[Supabase] ⚡ Khởi tạo kết nối Supabase Cloud:', supabaseUrl);
}

const BUCKET_NAME = 'laptop-media';

const POST_DB_FIELDS = [
  'id',
  'machine_code',
  'machine_name',
  'content',
  'price',
  'media_files',
  'scheduled_time',
  'status',
  'media_reminder_sent',
  'cloud_link',
  'created_at',
  'posted_at',
  'failed_at',
  'skipped_at',
  'fb_post_id',
  'fb_post_url',
  'is_simulation',
  'last_message',
  'error_message'
];

function mapPostRow(row = {}) {
  return {
    id: row.id,
    machineCode: row.machine_code ?? row.machineCode,
    machineName: row.machine_name ?? row.machineName,
    content: row.content,
    price: row.price,
    mediaFiles: row.media_files ?? row.mediaFiles ?? [],
    scheduledTime: row.scheduled_time ?? row.scheduledTime,
    status: row.status,
    mediaReminderSent: row.media_reminder_sent ?? row.mediaReminderSent,
    cloudLink: row.cloud_link ?? row.cloudLink,
    createdAt: row.created_at ?? row.createdAt,
    postedAt: row.posted_at ?? row.postedAt,
    failedAt: row.failed_at ?? row.failedAt,
    skippedAt: row.skipped_at ?? row.skippedAt,
    fbPostId: row.fb_post_id ?? row.fbPostId,
    fbPostUrl: row.fb_post_url ?? row.fbPostUrl,
    isSimulation: row.is_simulation ?? row.isSimulation,
    lastMessage: row.last_message ?? row.lastMessage,
    errorMessage: row.error_message ?? row.errorMessage
  };
}

function isTestMode() {
  return process.env.VG_TEST_MODE === '1';
}

function readLocalPosts() {
  const runtime = require('../utils/runtime');
  const files = process.env.VG_DATA_DIR
    ? [runtime.dataFile('posts.json')]
    : [runtime.tmpFile('posts.json'), runtime.dataFile('posts.json')];
  for (const file of files) {
    try {
      if (fs.existsSync(file)) {
        return JSON.parse(fs.readFileSync(file, 'utf8') || '[]');
      }
    } catch (e) {
      console.error('[Supabase] Error reading fallback posts:', e.message);
    }
  }
  return [];
}

/**
 * Fetch a single post by ID from Supabase or local fallback storage.
 */
async function fetchPostByIdFromDb(id) {
  if (supabase && !isTestMode()) {
    try {
      const { data, error } = await supabase
        .from('posts')
        .select(POST_DB_FIELDS.join(','))
        .eq('id', id)
        .maybeSingle();

      if (!error) {
        if (data) return mapPostRow(data);
        // Nếu Supabase không lỗi mà không thấy row, vẫn kiểm tra local fallback nếu local đang giữ dữ liệu
      } else {
        console.warn('[Supabase fetchPostById Notice]', error.message);
      }
    } catch (e) {
      console.warn('[Supabase fetchPostById Exception]', e.message);
    }
  }

  const post = readLocalPosts().find(p => String(p.id) === String(id));
  return post ? mapPostRow(post) : null;
}

/**
 * Upload a file Buffer directly to Supabase Storage
 */
async function uploadToSupabaseStorage(fileBuffer, originalFilename, mimetype) {
  if (!supabase) return null;

  try {
    const isVideo = (mimetype && mimetype.startsWith('video/')) || /\.(mp4|mov|avi|mkv|webm|3gp)$/i.test(originalFilename || '');
    const defaultExt = isVideo ? '.mp4' : '.jpg';
    const ext = path.extname(originalFilename) || defaultExt;
    const resolvedMime = mimetype || (isVideo ? 'video/mp4' : 'image/jpeg');
    const uniqueName = `${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`;

    const { data, error } = await supabase.storage
      .from(BUCKET_NAME)
      .upload(uniqueName, fileBuffer, {
        contentType: resolvedMime,
        upsert: true
      });

    if (error) {
      console.error('[Supabase Storage Upload Error]', error.message);
      const msg = String(error.message || '');
      if (
        error.status === 402 ||
        error.statusCode === 402 ||
        error.code === 'exceed_egress_quota' ||
        msg.includes('exceed_egress_quota')
      ) {
        return {
          error: 'STORAGE_EGRESS_QUOTA',
          retryable: false,
          message: error.message
        };
      }
      return null;
    }

    const { data: publicUrlData } = supabase.storage
      .from(BUCKET_NAME)
      .getPublicUrl(uniqueName);

    return {
      filename: uniqueName,
      originalname: originalFilename,
      mimetype: resolvedMime,
      url: publicUrlData.publicUrl,
      size: fileBuffer.length,
      storage: 'supabase'
    };
  } catch (err) {
    console.error('[Supabase Storage Exception]', err.message);
    const msg = String(err.message || '');
    if (
      err.status === 402 ||
      err.statusCode === 402 ||
      err.code === 'exceed_egress_quota' ||
      msg.includes('exceed_egress_quota')
    ) {
      return {
        error: 'STORAGE_EGRESS_QUOTA',
        retryable: false,
        message: err.message
      };
    }
    return null;
  }
}

/**
 * Fetch personal/posted posts due within the last 24h without pulling the entire posts table.
 */
async function fetchDuePersonalPostsFromDb(includeFanpage = true) {
  const now = Date.now();
  const maxLookbackMs = 24 * 60 * 60 * 1000;
  const queryLookbackMs = 7 * 24 * 60 * 60 * 1000;
  const statuses = includeFanpage ? ['personal_draft', 'posted'] : ['personal_draft'];

  const toDuePost = (post) => {
    if (!post || !post.id) return null;
    if ((post.lastMessage || '').includes('[PERSONAL_DONE]')) return null;

    const mediaFiles = Array.isArray(post.mediaFiles) ? post.mediaFiles : [];
    const mediaUrls = mediaFiles
      .map(m => (typeof m === 'string' ? m : (m && (m.url || m.path) ? (m.url || m.path) : '')))
      .filter(u => typeof u === 'string' && u.startsWith('http'));

    if (mediaUrls.length === 0) return null;

    const isPersonalDraft = post.status === 'personal_draft';
    const refTimeStr = isPersonalDraft
      ? (post.scheduledTime || post.createdAt)
      : (post.postedAt || post.scheduledTime);

    if (refTimeStr) {
      const refMs = new Date(refTimeStr).getTime();
      if (!Number.isNaN(refMs)) {
        if (refMs > now) return null;
        if (now - refMs > maxLookbackMs) return null;
      }
    }

    return {
      id: post.id,
      machineCode: post.machineCode || '',
      machineName: post.machineName || '',
      content: post.content || '',
      mediaUrls,
      scheduledTime: post.scheduledTime || null,
      postedAt: post.postedAt || null,
      lastMessage: post.lastMessage || null,
      createdAt: post.createdAt || null,
      status: post.status
    };
  };

  if (supabase && !isTestMode()) {
    try {
      const { data, error } = await supabase
        .from('posts')
        .select('id,machine_code,machine_name,content,media_files,scheduled_time,posted_at,status,last_message,created_at')
        .in('status', statuses)
        .gte('created_at', new Date(now - queryLookbackMs).toISOString())
        .order('created_at', { ascending: false })
        .limit(50);

      if (!error && Array.isArray(data)) {
        return data
          .map(mapPostRow)
          .map(toDuePost)
          .filter(Boolean)
          .sort((a, b) => new Date(a.scheduledTime || a.postedAt || 0) - new Date(b.scheduledTime || b.postedAt || 0));
      }
    } catch (e) {
      console.warn('[Supabase fetchDuePersonalPosts Exception]', e.message);
    }
  }

  return readLocalPosts()
    .filter(p => statuses.includes(p.status))
    .map(mapPostRow)
    .map(toDuePost)
    .filter(Boolean)
    .sort((a, b) => new Date(a.scheduledTime || a.postedAt || 0) - new Date(b.scheduledTime || b.postedAt || 0));
}

/**
 * Fetch cockpit counts & next 6 upcoming queued posts without pulling full history.
 */
async function fetchCockpitSummaryFromDb() {
  const queueStatuses = ['queued', 'processing', 'pending_media', 'skipped_no_media'];

  if (supabase && !isTestMode()) {
    try {
      const [queueResult, historyResult, upcomingResult, lastQueuedResult] = await Promise.all([
        supabase.from('posts').select('id', { count: 'exact', head: true }).in('status', queueStatuses),
        supabase.from('posts').select('id', { count: 'exact', head: true }).eq('status', 'posted'),
        supabase
          .from('posts')
          .select('id,machine_code,machine_name,price,scheduled_time,status,media_files')
          .in('status', queueStatuses)
          .order('scheduled_time', { ascending: true })
          .limit(6),
        supabase
          .from('posts')
          .select('scheduled_time')
          .in('status', queueStatuses)
          .not('scheduled_time', 'is', null)
          .order('scheduled_time', { ascending: false })
          .limit(1)
      ]);

      if (!queueResult.error && !historyResult.error && !upcomingResult.error && !lastQueuedResult.error) {
        const recentUpcoming = (upcomingResult.data || []).map(row => ({
          id: row.id,
          machineCode: row.machine_code,
          machineName: row.machine_name,
          price: row.price,
          scheduledTime: row.scheduled_time,
          status: row.status,
          mediaFiles: row.media_files || []
        }));
        const lastRow = (lastQueuedResult.data || [])[0];
        return {
          queueCount: queueResult.count || 0,
          historyCount: historyResult.count || 0,
          nextPost: recentUpcoming[0] || null,
          scheduledUntil: lastRow ? lastRow.scheduled_time : null,
          recentUpcoming
        };
      }
    } catch (e) {
      console.warn('[Supabase fetchCockpitSummary Exception]', e.message);
    }
  }

  const posts = readLocalPosts().map(mapPostRow);
  const queuedPosts = posts.filter(p => queueStatuses.includes(p.status));
  const sortedQueued = [...queuedPosts].sort((a, b) => new Date(a.scheduledTime || 0) - new Date(b.scheduledTime || 0));
  const recentUpcoming = sortedQueued.slice(0, 6).map(p => ({
    id: p.id,
    machineCode: p.machineCode,
    machineName: p.machineName,
    price: p.price,
    scheduledTime: p.scheduledTime,
    status: p.status,
    mediaFiles: p.mediaFiles || []
  }));
  const lastPost = sortedQueued[sortedQueued.length - 1] || null;
  return {
    queueCount: queuedPosts.length,
    historyCount: posts.filter(p => p.status === 'posted').length,
    nextPost: recentUpcoming[0] || null,
    scheduledUntil: lastPost ? lastPost.scheduledTime : null,
    recentUpcoming
  };
}

/**
 * Fetch only due/reminder-window posts for scheduler without pulling full history.
 */
async function fetchDueQueuedPostsFromDb(windowIso) {
  const targetIso = windowIso || new Date(Date.now() + 26 * 60 * 1000).toISOString();
  if (supabase && !isTestMode()) {
    try {
      const { data, error } = await supabase
        .from('posts')
        .select(POST_DB_FIELDS.join(','))
        .in('status', ['queued', 'pending_media'])
        .not('scheduled_time', 'is', null)
        .lte('scheduled_time', targetIso)
        .order('scheduled_time', { ascending: true });

      if (!error && Array.isArray(data)) {
        return data.map(mapPostRow);
      }
    } catch (e) {
      console.warn('[Supabase fetchDueQueuedPosts Exception]', e.message);
    }
  }

  const cutoffMs = new Date(targetIso).getTime();
  return readLocalPosts()
    .map(mapPostRow)
    .filter(p => ['queued', 'pending_media'].includes(p.status) && p.scheduledTime && new Date(p.scheduledTime).getTime() <= cutoffMs);
}

/**
 * Query posts with optional status filter, pagination, cursor and summary projection.
 */
async function queryPostsFromDb({ status, limit = 50, cursor, fields, paged = false } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
  const statuses = typeof status === 'string'
    ? status.split(',').map(s => s.trim()).filter(Boolean)
    : (Array.isArray(status) ? status : []);

  const selectFields = fields === 'schedule'
    ? 'id,scheduled_time,status'
    : (fields === 'summary'
      ? 'id,machine_code,machine_name,price,scheduled_time,status,media_files,posted_at,created_at,content,fb_post_url,error_message,last_message'
      : POST_DB_FIELDS.join(','));

  const mapResult = (row) => {
    const post = mapPostRow(row);
    if (fields === 'summary') {
      const mFiles = Array.isArray(post.mediaFiles) ? post.mediaFiles : [];
      post.contentPreview = String(post.content || '').slice(0, 180);
      const firstItem = mFiles[0];
      const firstItemUrl = firstItem ? (typeof firstItem === 'string' ? firstItem : (firstItem.url || firstItem.path || null)) : null;
      const firstItemIsVideo = Boolean(
        firstItem && (
          (firstItem.mimetype && String(firstItem.mimetype).toLowerCase().startsWith('video/')) ||
          (firstItemUrl && /\.(mp4|mov|webm|mkv|avi|3gp)$/i.test(firstItemUrl))
        )
      );
      const firstImg = mFiles.find(m => {
        const u = typeof m === 'string' ? m : (m && (m.url || m.path) ? (m.url || m.path) : '');
        return u && !/\.(mp4|mov|webm|mkv|avi|3gp)$/i.test(u);
      });
      post.firstMediaUrl = firstItemUrl;
      post.firstMediaIsVideo = firstItemIsVideo;
      post.thumbnailUrl = firstImg ? (typeof firstImg === 'string' ? firstImg : (firstImg.url || firstImg.path || null)) : null;
      post.mediaCount = mFiles.length;
      delete post.content;
      delete post.mediaFiles;
    } else if (fields === 'schedule') {
      return { id: post.id, scheduledTime: post.scheduledTime, status: post.status };
    }
    return post;
  };

  if (supabase && !isTestMode()) {
    try {
      let query = supabase
        .from('posts')
        .select(selectFields)
        .order('created_at', { ascending: false })
        .limit(paged ? safeLimit + 1 : safeLimit);

      if (statuses.length > 0) {
        query = query.in('status', statuses);
      }
      if (cursor) {
        query = query.lt('created_at', cursor);
      }

      const { data, error } = await query;
      if (!error && Array.isArray(data)) {
        const mapped = data.map(mapResult);
        if (paged) {
          const hasMore = mapped.length > safeLimit;
          const items = mapped.slice(0, safeLimit);
          return {
            items,
            nextCursor: items.length ? (items[items.length - 1].createdAt || null) : null,
            hasMore
          };
        }
        return mapped;
      }
    } catch (e) {
      console.warn('[Supabase queryPosts Exception]', e.message);
    }
  }

  let posts = readLocalPosts().map(mapPostRow);
  if (statuses.length > 0) {
    posts = posts.filter(p => statuses.includes(p.status));
  }
  if (cursor) {
    const cursorMs = new Date(cursor).getTime();
    posts = posts.filter(p => {
      const ms = new Date(p.createdAt || 0).getTime();
      return !Number.isNaN(ms) && ms < cursorMs;
    });
  }
  posts.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());

  if (paged) {
    const mapped = posts.slice(0, safeLimit + 1).map(mapResult);
    const hasMore = mapped.length > safeLimit;
    const items = mapped.slice(0, safeLimit);
    return {
      items,
      nextCursor: items.length ? (items[items.length - 1].createdAt || null) : null,
      hasMore
    };
  }
  return posts.slice(0, safeLimit).map(mapResult);
}

/**
 * Delete a file from Supabase Storage
 */
async function deleteFromSupabaseStorage(filename) {
  if (!supabase || !filename) return;
  try {
    await supabase.storage.from(BUCKET_NAME).remove([filename]);
  } catch (e) {
    console.error('[Supabase Storage Delete Error]', e.message);
  }
}

/**
 * Fetch all posts from Supabase (falls back to local data/posts.json)
 */
async function fetchAllPostsFromDb() {
  if (supabase && !isTestMode()) {
    try {
      const { data, error } = await supabase
        .from('posts')
        .select('*')
        .order('created_at', { ascending: false });

      if (!error && Array.isArray(data)) {
        return data.map(row => ({
          id: row.id,
          machineCode: row.machine_code,
          machineName: row.machine_name,
          content: row.content,
          price: row.price,
          mediaFiles: row.media_files || [],
          scheduledTime: row.scheduled_time,
          status: row.status,
          mediaReminderSent: row.media_reminder_sent,
          cloudLink: row.cloud_link,
          createdAt: row.created_at,
          postedAt: row.posted_at,
          failedAt: row.failed_at,
          skippedAt: row.skipped_at,
          fbPostId: row.fb_post_id,
          fbPostUrl: row.fb_post_url,
          isSimulation: row.is_simulation,
          lastMessage: row.last_message,
          errorMessage: row.error_message
        }));
      }
    } catch (err) {
      console.warn('[Supabase fetchAllPosts Exception]', err.message);
    }
  }

  // Fallback to /tmp/posts.json or local posts.json
  const runtime = require('../utils/runtime');
  const tmpFile = runtime.tmpFile('posts.json');
  const localFile = runtime.dataFile('posts.json');
  try {
    if (fs.existsSync(tmpFile)) {
      return JSON.parse(fs.readFileSync(tmpFile, 'utf8') || '[]');
    }
    if (fs.existsSync(localFile)) {
      return JSON.parse(fs.readFileSync(localFile, 'utf8') || '[]');
    }
  } catch (e) {
    console.error('Error reading fallback local posts:', e);
  }
  return [];
}

/**
 * Save / Upsert a single post to Supabase
 */
async function upsertPostToDb(post) {
  if (supabase && !isTestMode()) {
    try {
      const row = {
        id: post.id,
        machine_code: post.machineCode,
        machine_name: post.machineName,
        content: post.content,
        price: post.price,
        media_files: post.mediaFiles || [],
        scheduled_time: post.scheduledTime,
        status: post.status,
        media_reminder_sent: post.mediaReminderSent || false,
        cloud_link: post.cloudLink || null,
        created_at: post.createdAt || new Date().toISOString(),
        posted_at: post.postedAt || null,
        failed_at: post.failedAt || null,
        skipped_at: post.skippedAt || null,
        fb_post_id: post.fbPostId || null,
        fb_post_url: post.fbPostUrl || null,
        is_simulation: post.isSimulation || false,
        last_message: post.lastMessage || null,
        error_message: post.errorMessage || null
      };

      const { error } = await supabase.from('posts').upsert(row);
      if (error) {
        console.warn('[Supabase Upsert Post Notice]', error.message);
      }
    } catch (e) {
      // Ignore if table not created yet
    }
  }
}

/**
 * Delete a post from Supabase
 */
async function deletePostFromDb(postId) {
  if (supabase && !isTestMode()) {
    try {
      await supabase.from('posts').delete().eq('id', postId);
    } catch (e) {
      console.warn('[Supabase Delete Post Notice]', e.message);
    }
  }
}

/**
 * Fetch settings from Supabase
 */
async function fetchSettingsFromDb() {
  if (supabase) {
    try {
      const { data, error } = await supabase
        .from('settings')
        .select('data')
        .eq('id', 'app_settings')
        .single();

      if (!error && data && data.data) {
        return data.data;
      }
    } catch (e) {}
  }
  return null;
}

/**
 * Save settings to Supabase
 */
async function saveSettingsToDb(settings) {
  if (supabase) {
    try {
      await supabase.from('settings').upsert({
        id: 'app_settings',
        data: settings,
        updated_at: new Date().toISOString()
      });
    } catch (e) {}
  }
}

module.exports = {
  supabase,
  uploadToSupabaseStorage,
  deleteFromSupabaseStorage,
  fetchAllPostsFromDb,
  fetchPostByIdFromDb,
  fetchDuePersonalPostsFromDb,
  fetchCockpitSummaryFromDb,
  fetchDueQueuedPostsFromDb,
  queryPostsFromDb,
  upsertPostToDb,
  deletePostFromDb,
  fetchSettingsFromDb,
  saveSettingsToDb
};
