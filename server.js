process.env.TZ = 'Asia/Ho_Chi_Minh';
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const axios = require('axios');
require('dotenv').config();

const { generatePostWithGemini, sanitizeRawText, extractExplicitMachineCode } = require('./services/gemini');
const { verifyPageToken } = require('./services/facebook');
const { sendTestEmail } = require('./services/mailer');
const {
  handleTelegramUpdate,
  setTelegramWebhook,
  sendTelegramMessage
} = require('./services/telegram');
const { parseStockTableFromImage } = require('./services/tableParser');
const {
  uploadToSupabaseStorage,
  deleteFromSupabaseStorage,
  upsertPostToDb,
  deletePostFromDb
} = require('./services/supabase');
const { normalizeMachineCode, isValidMachineCode, deduplicateItemsByCode } = require('./utils/dedup');
const { inspectMedia } = require('./services/mediaFilter');
const {
  startScheduler,
  executePost,
  checkAndPublishDuePosts,
  getNextAvailableScheduleTime,
  getConsecutiveScheduleSlots,
  getPosts,
  savePosts,
  getSettings,
  saveSettings
} = require('./services/scheduler');
const dataPostService = require('./services/dataPost');

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(path.join(__dirname, 'public', 'uploads')));

// Dedicated routes for Web App Dashboard Cockpit
app.get(['/app', '/dashboard', '/cockpit'], (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'app.html'));
});

// Storage configuration for media uploads: Memory storage for universal serverless/Vercel support
const storage = multer.memoryStorage();

const upload = multer({
  storage,
  limits: { fileSize: 200 * 1024 * 1024 } // 200MB max per video/image
});

// ======================== API ROUTES ========================

// 1. Get current settings
app.get('/api/settings', async (req, res) => {
  try {
    const settings = await getSettings();
    res.json(settings);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 1.1. Autonomous Cockpit Status Overview
app.get('/api/cockpit/status', async (req, res) => {
  try {
    const posts = await getPosts();
    const queuedPosts = posts.filter(p => p.status === 'queued' || p.status === 'processing' || p.status === 'pending_media' || p.status === 'skipped_no_media');
    const historyPosts = posts.filter(p => p.status === 'posted');
    const templates = await dataPostService.getModelTemplates();

    const sortedQueued = [...queuedPosts].sort((a, b) => {
      const tA = new Date(a.scheduled_time || a.scheduledTime || 0).getTime();
      const tB = new Date(b.scheduled_time || b.scheduledTime || 0).getTime();
      return tA - tB;
    });

    const nextPost = sortedQueued[0] || null;
    const lastPost = sortedQueued[sortedQueued.length - 1] || null;

    res.json({
      success: true,
      queueCount: queuedPosts.length,
      historyCount: historyPosts.length,
      templateCount: templates.length,
      nextPost,
      scheduledUntil: lastPost ? (lastPost.scheduled_time || lastPost.scheduledTime) : null,
      recentUpcoming: sortedQueued.slice(0, 6)
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2. Update settings
app.post('/api/settings', async (req, res) => {
  try {
    const currentSettings = await getSettings();
    const newSettings = { ...currentSettings, ...req.body };
    await saveSettings(newSettings);
    res.json({ success: true, settings: newSettings, message: 'Đã lưu cấu hình thành công!' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 3. Test Facebook Page Connection
app.post('/api/test-fb', async (req, res) => {
  try {
    const settings = await getSettings();
    const pageId = req.body.fanpageId || settings.fanpageId;
    const token = req.body.facebookPageToken || settings.facebookPageToken;

    const result = await verifyPageToken(pageId, token);
    res.json(result);
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// 3.1. Test Email Connection
app.post('/api/test-email', async (req, res) => {
  try {
    const currentSettings = await getSettings();
    const testConfig = { ...currentSettings, ...req.body };
    const result = await sendTestEmail(testConfig);
    res.json(result);
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

// 3.2. Telegram Webhook (Processes updates from Telegram)
app.post('/api/telegram-webhook', async (req, res) => {
  // Respond 200 immediately to Telegram so webhook never times out
  res.status(200).json({ ok: true });

  try {
    const settings = await getSettings();
    await handleTelegramUpdate(req.body, settings, {
      getPosts,
      savePosts,
      upsertPostToDb,
      publishPost: executePost
    });
  } catch (err) {
    console.error('[Server] Telegram Webhook Error:', err);
  }
});

// 3.3. Setup Telegram Webhook
app.post('/api/telegram/setup-webhook', async (req, res) => {
  try {
    const settings = await getSettings();
    const token = req.body.telegramBotToken || settings.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN;
    if (!token) {
      return res.status(400).json({ success: false, error: 'Chưa có Telegram Bot Token. Vui lòng nhập token trước.' });
    }

    const host = req.get('host');
    const protocol = req.protocol === 'https' || req.get('x-forwarded-proto') === 'https' ? 'https' : 'http';
    const baseUrl = process.env.BASE_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : `${protocol}://${host}`);
    const webhookUrl = `${baseUrl}/api/telegram-webhook`;

    const result = await setTelegramWebhook(token, webhookUrl);
    res.json({
      success: true,
      webhookUrl,
      result,
      message: `Đã kích hoạt Webhook thành công tới: ${webhookUrl}`
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 3.4. Test Telegram Message
app.post('/api/telegram/test-message', async (req, res) => {
  try {
    const settings = await getSettings();
    const token = req.body.telegramBotToken || settings.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN;
    const chatId = req.body.telegramChatId || settings.telegramChatId || process.env.TELEGRAM_CHAT_ID;

    if (!token || !chatId) {
      return res.status(400).json({ success: false, error: 'Vui lòng cung cấp cả Bot Token và Chat ID để gửi tin nhắn thử.' });
    }

    const testText = `
🔔 <b>XIN CHÀO ANH VƯƠNG GIA!</b>
────────────────────────
Đây là tin nhắn thử nghiệm từ hệ thống <b>Laptop Vương Gia Autopost</b>.
Kết nối giữa Telegram Bot và Fanpage đã sẵn sàng 100%!

Từ bây giờ anh có thể:
1️⃣ Chọn 1 video + nhiều ảnh, dán bài Zalo vào Chú thích và gửi vào đây.
2️⃣ Bấm <b>[⚡ Đăng ngay]</b> khi muốn xuất bản tức thì.
────────────────────────
    `.trim();

    await sendTelegramMessage(token, chatId, testText, {
      reply_markup: {
        inline_keyboard: [
          [{ text: '🌐 Mở Dashboard Web', url: 'https://auto-post-fanpage-coral.vercel.app' }]
        ]
      }
    });

    res.json({ success: true, message: 'Đã gửi tin nhắn thử nghiệm thành công tới Telegram!' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 4. AI Generate Post Content
app.post('/api/generate-content', async (req, res) => {
  try {
    const { rawText, customPrice, imageBase64 } = req.body;
    const settings = await getSettings();

    const result = await generatePostWithGemini(rawText, settings, customPrice, imageBase64);
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 5. Upload Media Files (Images / Videos - Up to 35 files)
app.post('/api/upload-media', upload.array('files', 35), async (req, res) => {
  try {
    const files = [];
    for (const f of (req.files || [])) {
      if (f.mimetype && !f.mimetype.startsWith('video/')) {
        const banCheck = inspectMedia({ buffer: f.buffer, url: f.originalname });
        if (banCheck.isBanned) {
          console.log(`[MediaFilter] 🚫 Bỏ qua tệp tải lên cấm: ${banCheck.reason} (${f.originalname})`);
          continue;
        }
      }
      let fileObj = null;
      try {
        const supaRes = await uploadToSupabaseStorage(f.buffer, f.originalname, f.mimetype);
        if (supaRes && supaRes.url) {
          fileObj = supaRes;
        }
      } catch (err) {
        console.warn('[Storage] Supabase upload failed, using local/tmp fallback:', err.message);
      }

      if (!fileObj) {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
        const isVideo = (f.mimetype && f.mimetype.startsWith('video/')) || /\.(mp4|mov|avi|mkv|webm|3gp)$/i.test(f.originalname || '');
        const ext = path.extname(f.originalname) || (isVideo ? '.mp4' : '.jpg');
        const filename = `${uniqueSuffix}${ext}`;
        let localPath = null;
        try {
          const uploadDir = process.env.VERCEL ? path.join('/tmp', 'uploads') : path.join(__dirname, 'public', 'uploads');
          if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
          localPath = path.join(uploadDir, filename);
          fs.writeFileSync(localPath, f.buffer);
        } catch (e) {
          console.warn('[Storage] Local write notice:', e.message);
        }

        fileObj = {
          originalname: f.originalname,
          filename: filename,
          path: localPath,
          url: `/uploads/${filename}`,
          mimetype: f.mimetype || (isVideo ? 'video/mp4' : 'image/jpeg'),
          size: f.size
        };
      }

      files.push(fileObj);
    }
    res.json({ success: true, files });
  } catch (error) {
    console.error('[UploadMedia Error]', error);
    res.status(500).json({ error: error.message });
  }
});

// Route: Quick Upload Page for mobile 1-click photo upload from email
app.get('/quick-upload', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'quick-upload.html'));
});

// Parse Excel Stock Table Image into structured items (with auto-deduplication)
app.post('/api/parse-table', async (req, res) => {
  try {
    const { imageBase64 } = req.body;
    const settings = await getSettings();
    const rawItems = await parseStockTableFromImage(imageBase64, settings);

    // Auto-deduplicate parsed items: if duplicate machine codes exist in table/images, keep newest!
    const { dedupedItems, replacedCount, replacedCodes } = deduplicateItemsByCode(rawItems);

    res.json({
      success: true,
      count: dedupedItems.length,
      replacedCount,
      replacedCodes,
      items: dedupedItems
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Batch schedule multiple items from stock table (with auto-deduplication & old queue replacement)
app.post('/api/batch-schedule', async (req, res) => {
  try {
    const { items = [] } = req.body;
    if (items.length === 0) {
      return res.status(400).json({ success: false, error: 'Danh sách máy trống.' });
    }

    // 1. Deduplicate inside the incoming items: if user selected duplicate codes, keep the newest one!
    const { dedupedItems } = deduplicateItemsByCode(items);

    let posts = await getPosts();
    const replacedCodes = [];

    // 2. Check against existing queue: If any item code is already in queue (queued or pending_media),
    // delete the old post so the new post replaces it cleanly!
    for (const item of dedupedItems) {
      const norm = normalizeMachineCode(item.machineCode);
      if (isValidMachineCode(norm)) {
        const oldIndex = posts.findIndex(p => 
          (p.status === 'queued' || p.status === 'pending_media' || p.status === 'skipped_no_media') &&
          normalizeMachineCode(p.machineCode) === norm
        );
        if (oldIndex !== -1) {
          const oldPost = posts[oldIndex];
          console.log(`[Deduplicate] 🗑️ Tự động xóa bài cũ #${norm} (ID: ${oldPost.id}) trong hàng đợi để thay bằng bài mới.`);
          posts.splice(oldIndex, 1);
          await deletePostFromDb(oldPost.id);
          if (!replacedCodes.includes(norm)) replacedCodes.push(norm);
        }
      }
    }

    const slots = await getConsecutiveScheduleSlots(dedupedItems.length);
    const newPosts = [];

    for (let index = 0; index < dedupedItems.length; index++) {
      const item = dedupedItems[index];
      const scheduledTime = slots[index] || (await getNextAvailableScheduleTime());
      const newPost = {
        id: 'post_' + (Date.now() + index),
        machineCode: (item.machineCode || 'MÁY').toUpperCase(),
        machineName: item.machineName || 'Laptop Nhật Bãi',
        content: item.postContent || '',
        price: item.price || '',
        mediaFiles: [], // Starts empty, waiting for photos
        scheduledTime,
        status: 'pending_media', // Waiting for media from email reminder
        mediaReminderSent: false,
        createdAt: new Date().toISOString()
      };
      posts.unshift(newPost);
      newPosts.push(newPost);
    }

    await savePosts(posts);
    for (const np of newPosts) {
      await upsertPostToDb(np);
    }

    let message = `Đã lên lịch hàng loạt thành công cho ${newPosts.length} máy!`;
    if (replacedCodes.length > 0) {
      message += ` (Đã tự động xóa ${replacedCodes.length} mã cũ bị trùng: #${replacedCodes.join(', #')}, thay bằng mã mới)`;
    }

    res.json({
      success: true,
      count: newPosts.length,
      replacedCount: replacedCodes.length,
      replacedCodes,
      message,
      posts: newPosts
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Get single post details
app.get('/api/posts/:id', async (req, res) => {
  try {
    const posts = await getPosts();
    const post = posts.find(p => p.id === req.params.id);
    if (!post) return res.status(404).json({ error: 'Không tìm thấy bài viết.' });
    res.json(post);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Attach media to a post from Mobile Quick-Upload or Web (Up to 35 files)
app.post('/api/posts/:id/attach-media', upload.array('files', 35), async (req, res) => {
  try {
    const posts = await getPosts();
    const post = posts.find(p => p.id === req.params.id);
    if (!post) return res.status(404).json({ error: 'Không tìm thấy bài viết.' });

    const newFiles = [];
    for (const f of (req.files || [])) {
      if (f.mimetype && !f.mimetype.startsWith('video/')) {
        const banCheck = inspectMedia({ buffer: f.buffer, url: f.originalname });
        if (banCheck.isBanned) {
          console.log(`[MediaFilter] 🚫 Bỏ qua tệp tải lên cấm: ${banCheck.reason} (${f.originalname})`);
          continue;
        }
      }
      let fileObj = null;
      try {
        const supaRes = await uploadToSupabaseStorage(f.buffer, f.originalname, f.mimetype);
        if (supaRes && supaRes.url) {
          fileObj = supaRes;
        }
      } catch (err) {
        console.warn('[Storage] Supabase upload failed, using local/tmp fallback:', err.message);
      }

      if (!fileObj) {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
        const isVideo = (f.mimetype && f.mimetype.startsWith('video/')) || /\.(mp4|mov|avi|mkv|webm|3gp)$/i.test(f.originalname || '');
        const ext = path.extname(f.originalname) || (isVideo ? '.mp4' : '.jpg');
        const filename = `${uniqueSuffix}${ext}`;
        let localPath = null;
        try {
          const uploadDir = process.env.VERCEL ? path.join('/tmp', 'uploads') : path.join(__dirname, 'public', 'uploads');
          if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
          localPath = path.join(uploadDir, filename);
          fs.writeFileSync(localPath, f.buffer);
        } catch (e) {
          console.warn('[Storage] Local write notice:', e.message);
        }

        fileObj = {
          originalname: f.originalname,
          filename: filename,
          path: localPath,
          url: `/uploads/${filename}`,
          mimetype: f.mimetype || (isVideo ? 'video/mp4' : 'image/jpeg'),
          size: f.size
        };
      }

      newFiles.push(fileObj);
    }

    if (!post.mediaFiles) post.mediaFiles = [];
    post.mediaFiles = [...post.mediaFiles, ...newFiles];

    if (req.body.cloudLink) {
      post.cloudLink = req.body.cloudLink;
    }

    // Now that media is supplied, move post to queued (ready to publish)
    if (post.mediaFiles.length > 0 || post.cloudLink) {
      post.status = 'queued';
    }

    post.mediaReminderSent = true;
    await savePosts(posts);
    await upsertPostToDb(post);

    console.log(`[QuickUpload] 📸 Đã cập nhật ${newFiles.length} tệp media cho bài [${post.id}] - Mã #${post.machineCode}`);
    res.json({ success: true, post, message: 'Đã cập nhật hình ảnh thành công!' });
  } catch (error) {
    console.error('[AttachMedia Error]', error);
    res.status(500).json({ error: error.message });
  }
});

// Remove a media file from a post
app.delete('/api/posts/:id/media/:filename', async (req, res) => {
  try {
    const posts = await getPosts();
    const post = posts.find(p => p.id === req.params.id);
    if (!post) return res.status(404).json({ error: 'Không tìm thấy bài viết.' });

    if (post.mediaFiles) {
      const targetName = decodeURIComponent(req.params.filename || '');
      post.mediaFiles = post.mediaFiles.filter(m => {
        if (!m) return false;
        const fname = m.filename || '';
        const urlBase = m.url ? decodeURIComponent(String(m.url).split('?')[0].split('/').pop() || '') : '';
        return fname !== targetName && urlBase !== targetName;
      });
    }
    await savePosts(posts);
    await upsertPostToDb(post);
    res.json({ success: true, post });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 6. Get Next Suggested Schedule Slot
app.get('/api/next-slot', async (req, res) => {
  try {
    const nextSlot = await getNextAvailableScheduleTime();
    res.json({ nextSlot });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 7. Get All Posts (Queued, Posted, Draft)
app.get('/api/posts', async (req, res) => {
  try {
    const posts = await getPosts();
    res.json(posts);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 8. Create or Schedule a Post (with auto-deduplication: replaces old post if same machine code is in queue)
app.post('/api/posts', async (req, res) => {
  try {
    const {
      machineCode,
      machineName,
      content,
      price,
      mediaFiles = [],
      scheduledTime,
      publishImmediately = false
    } = req.body;

    let posts = await getPosts();
    const normCode = normalizeMachineCode(machineCode);
    let replacedOldPost = null;

    // Auto-deduplication: Check if an existing queued post has the exact same machine code
    if (isValidMachineCode(normCode)) {
      const oldIndex = posts.findIndex(p => 
        (p.status === 'queued' || p.status === 'pending_media' || p.status === 'skipped_no_media') &&
        normalizeMachineCode(p.machineCode) === normCode
      );
      if (oldIndex !== -1) {
        replacedOldPost = posts[oldIndex];
        console.log(`[Deduplicate] 🗑️ Tìm thấy bài cũ trùng mã #${normCode} (ID: ${replacedOldPost.id}). Xóa mã cũ để thay thế bằng mã mới.`);
        posts.splice(oldIndex, 1);
        await deletePostFromDb(replacedOldPost.id);
      }
    }

    const nextAvailableTime = await getNextAvailableScheduleTime();

    // Strict Anti-Spam: Filter out any banned media (Zalo avatars, Excel spreadsheets, tiny images)
    const cleanedMedia = (mediaFiles || []).filter(m => {
      const url = typeof m === 'string' ? m : (m.url || '');
      const check = inspectMedia({ url });
      if (check.isBanned) {
        console.log(`[MediaFilter] 🚫 Loại bỏ ảnh cấm khỏi bài đăng: ${check.reason} (${url.slice(0, 80)})`);
        return false;
      }
      return true;
    });

    const newPost = {
      id: 'post_' + Date.now(),
      machineCode: (machineCode || 'MÁY').toUpperCase(),
      machineName: machineName || 'Laptop Nhật Bãi',
      content: content || '',
      price: price || '',
      mediaFiles: cleanedMedia,
      scheduledTime: publishImmediately ? new Date().toISOString() : (scheduledTime || nextAvailableTime),
      status: publishImmediately ? 'processing' : (cleanedMedia.length === 0 ? 'pending_media' : 'queued'),
      notes: cleanedMedia.length === 0 ? 'Chờ bổ sung ảnh máy thật (đã lọc bỏ ảnh đại diện/bảng tính).' : undefined,
      createdAt: new Date().toISOString()
    };

    if (publishImmediately) {
      posts.unshift(newPost);
      await savePosts(posts);
      await upsertPostToDb(newPost);
      // Run immediately
      executePost(newPost).then(async (executedPost) => {
        console.log(`[Instant Post] Hoàn tất đăng ngay bài ${newPost.id}`);
        await upsertPostToDb(executedPost);
      });
      return res.json({
        success: true,
        post: newPost,
        replacedOldPost: !!replacedOldPost,
        message: replacedOldPost
          ? `Đã đăng ngay mã #${newPost.machineCode}! (Đã tự động xóa bài cũ trùng mã trong hàng đợi)`
          : 'Đang tiến hành đăng bài lên Fanpage...'
      });
    } else {
      posts.unshift(newPost);
      await savePosts(posts);
      await upsertPostToDb(newPost);
      return res.json({
        success: true,
        post: newPost,
        replacedOldPost: !!replacedOldPost,
        message: replacedOldPost
          ? `Đã xếp mã #${newPost.machineCode} vào hàng đợi lúc ${new Date(newPost.scheduledTime).toLocaleString('vi-VN')}! (Đã tự động xóa bài cũ trùng mã)`
          : `Đã đưa bài vào hàng đợi lên lịch lúc: ${new Date(newPost.scheduledTime).toLocaleString('vi-VN')}`
      });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 8.1. Dedicated 1-Click Push from Chrome Extension (Zalo Web)
app.post('/api/extension/push-post', async (req, res) => {
  try {
    const { rawText, mediaUrls = [], publishImmediately = false, customPrice = '', target = 'fanpage' } = req.body;
    if (!rawText && (!mediaUrls || mediaUrls.length === 0)) {
      return res.status(400).json({ success: false, error: 'Thiếu nội dung hoặc ảnh/video từ Zalo.' });
    }

    const settings = await getSettings();

    // 1. AI or Fallback parse post content
    const textToParse = rawText || 'Laptop xách tay Nhật Bản chính hãng';
    const generated = await generatePostWithGemini(textToParse, settings, customPrice);

    const finalCode = generated.machineCode || extractExplicitMachineCode(textToParse) || String(Date.now()).slice(-4);
    const finalName = generated.machineName || `Laptop #${finalCode}`;

    // 2. Download media URLs or decode base64 and upload directly to Supabase Storage
    const uploadedMediaFiles = [];
    if (Array.isArray(mediaUrls) && mediaUrls.length > 0) {
      console.log(`[Extension] 📥 Đang xử lý ${mediaUrls.length} tệp media (kênh: ${target})...`);
      for (let i = 0; i < mediaUrls.length; i++) {
        const mUrl = mediaUrls[i];
        if (!mUrl) continue;

        try {
          let buffer;
          let mime = 'image/jpeg';
          let ext = '.jpg';
          let isVideo = false;

          // A. Handle Base64 Data URLs (from browser blobs)
          if (mUrl.startsWith('data:')) {
            const matches = mUrl.match(/^data:([^;]+);base64,(.+)$/);
            if (matches) {
              mime = matches[1];
              buffer = Buffer.from(matches[2], 'base64');
              isVideo = mime.startsWith('video/');
              ext = isVideo ? '.mp4' : (mime.includes('png') ? '.png' : '.jpg');
            } else {
              continue;
            }
          } else if (mUrl.startsWith('http')) {
            // B. Handle HTTP / HTTPS direct CDN URLs
            const mediaRes = await axios.get(mUrl, {
              responseType: 'arraybuffer',
              timeout: 30000,
              headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Referer': 'https://chat.zalo.me/'
              }
            });
            buffer = Buffer.from(mediaRes.data);
            const contentType = mediaRes.headers['content-type'] || '';
            isVideo = contentType.startsWith('video/') || /\.(mp4|mov|avi)$/i.test(mUrl);
            ext = isVideo ? '.mp4' : '.jpg';
            mime = isVideo ? 'video/mp4' : 'image/jpeg';
          } else {
            continue;
          }

          if (!isVideo) {
            const banCheck = inspectMedia({ buffer, url: mUrl });
            if (banCheck.isBanned) {
              console.log(`[MediaFilter] 🚫 Đã chặn ảnh cấm từ Zalo (#${finalCode}): ${banCheck.reason}`);
              continue;
            }
          }

          const originalName = `zalo_${finalCode}_${i + 1}${ext}`;
          const uploaded = await uploadToSupabaseStorage(buffer, originalName, mime);
          if (uploaded) {
            uploadedMediaFiles.push(uploaded);
            console.log(`[Extension] ✅ Đã lưu media #${i + 1} lên Supabase Storage:`, uploaded.url);
          }
        } catch (mediaErr) {
          console.warn(`[Extension] ⚠️ Lỗi xử lý media #${i + 1}:`, mediaErr.message);
        }
      }
    }

    // 2b. Auto-Replenish Fallback: Nếu bài thiếu ảnh hoặc toàn bộ ảnh bị bộ lọc chặn, tự động bù ảnh HD từ kho Template
    if (uploadedMediaFiles.length === 0) {
      try {
        const matchRes = await dataPostService.smartMatchTemplate(`${finalName || ''} ${rawText || ''} ${generated.content || ''}`);
        if (matchRes && matchRes.matched && matchRes.template && Array.isArray(matchRes.template.media_files) && matchRes.template.media_files.length > 0) {
          uploadedMediaFiles.push(...matchRes.template.media_files);
          console.log(`[AutoReplenish] 📸 Đã tự động bù ${uploadedMediaFiles.length} ảnh HD chính hãng từ template [${matchRes.template.model_name}] cho mã #${finalCode}`);
        }
      } catch (repErr) {
        console.warn('[AutoReplenish] Không thể bù ảnh từ template:', repErr.message);
      }
    }

    // 3. Build Post Object
    const scheduledTime = await getNextAvailableScheduleTime();
    const newPost = {
      id: `post_${Date.now()}`,
      machineCode: finalCode,
      machineName: finalName,
      content: generated.content,
      price: generated.price || customPrice || '',
      mediaFiles: uploadedMediaFiles,
      scheduledTime: scheduledTime,
      status: target === 'personal' ? 'personal_draft' : (uploadedMediaFiles.length > 0 ? 'queued' : 'pending_media'),
      targetChannel: target,
      mediaReminderSent: false,
      cloudLink: null,
      createdAt: new Date().toISOString(),
      postedAt: null,
      failedAt: null,
      skippedAt: null,
      fbPostId: null,
      fbPostUrl: null,
      isSimulation: false,
      lastMessage: `Được tạo bởi Zalo Extension (Chế độ: ${target})`
    };

    // 4. Save to Posts list & Supabase DB
    const posts = await getPosts();
    posts.unshift(newPost);
    await savePosts(posts);
    await upsertPostToDb(newPost);

    // 5. Handle Target: PERSONAL (Chỉ đăng trang cá nhân)
    if (target === 'personal') {
      return res.json({
        success: true,
        target: 'personal',
        post: newPost,
        message: `Đã chuẩn bị xong bài viết #${finalCode} kèm ${uploadedMediaFiles.length} ảnh HD cho Trang Cá Nhân!`
      });
    }

    // 6. Handle Target: BOTH (Đăng Fanpage ngay + Chuẩn bị link chia sẻ Trang Cá Nhân)
    if (target === 'both') {
      console.log(`[Extension] 🚀 Đang tiến hành đăng kép Fanpage + Cá nhân cho bài [${newPost.id}]...`);
      const published = await executePost(newPost);
      await upsertPostToDb(published);

      if (published.status === 'failed') {
        return res.status(500).json({
          success: false,
          target: 'both',
          post: published,
          error: published.errorMessage || 'Lỗi xuất bản Fanpage khi đăng kép',
          message: published.errorMessage || 'Lỗi xuất bản Fanpage khi đăng kép'
        });
      }

      const shareUrl = published.fbPostUrl
        ? `https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(published.fbPostUrl)}`
        : null;

      return res.json({
        success: true,
        target: 'both',
        post: published,
        fbPostUrl: published.fbPostUrl,
        shareUrl: shareUrl,
        message: 'Đã xuất bản thành công lên Fanpage và sẵn sàng chia sẻ lên Trang Cá Nhân!'
      });
    }

    // 7. Handle Target: FANPAGE (Đăng ngay hoặc lên lịch)
    if (publishImmediately) {
      console.log(`[Extension] ⚡ Đang tiến hành đăng ngay bài [${newPost.id}] lên Facebook...`);
      const published = await executePost(newPost);
      await upsertPostToDb(published);

      if (published.status === 'failed') {
        return res.status(500).json({
          success: false,
          target: 'fanpage',
          post: published,
          error: published.errorMessage || 'Lỗi xuất bản bài viết lên Facebook Fanpage',
          message: published.errorMessage || 'Lỗi xuất bản bài viết lên Facebook Fanpage'
        });
      }

      return res.json({
        success: true,
        target: 'fanpage',
        post: published,
        fbPostUrl: published.fbPostUrl,
        message: 'Đã xuất bản thành công bài viết lên Facebook Fanpage!'
      });
    }

    return res.json({
      success: true,
      target: 'fanpage',
      post: newPost,
      message: `Đã đưa bài #${finalCode} vào hàng đợi lên lịch lúc ${new Date(scheduledTime).toLocaleString('vi-VN')}!`
    });

  } catch (error) {
    console.error('[Extension Push Error]', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// 8b. Extension Auto-Scheduler: Lấy các bài đã đến giờ (hoặc vừa đăng Fanpage trong 24h) để Robot tự đăng Trang Cá Nhân
app.get('/api/extension/due-personal-posts', async (req, res) => {
  try {
    const includeFanpage = req.query.includeFanpage !== '0';
    const posts = await getPosts();
    const now = Date.now();
    const maxLookbackMs = 24 * 60 * 60 * 1000;

    const duePosts = [];
    for (const post of posts) {
      if (!post || !post.id) continue;
      if ((post.lastMessage || '').includes('[PERSONAL_DONE]')) continue;

      const mediaFiles = Array.isArray(post.mediaFiles) ? post.mediaFiles : [];
      const mediaUrls = mediaFiles
        .map(m => (typeof m === 'string' ? m : (m.url || m.path || '')))
        .filter(u => u && u.startsWith('http'));

      if (mediaUrls.length === 0) continue;

      const isPersonalDraft = post.status === 'personal_draft';
      const isRecentFanpagePosted = includeFanpage && post.status === 'posted';
      if (!isPersonalDraft && !isRecentFanpagePosted) continue;

      const refTimeStr = isPersonalDraft
        ? (post.scheduledTime || post.createdAt)
        : (post.postedAt || post.scheduledTime);

      if (refTimeStr) {
        const refMs = new Date(refTimeStr).getTime();
        if (!Number.isNaN(refMs)) {
          if (refMs > now) continue; // Chưa đến giờ hẹn
          if (now - refMs > maxLookbackMs) continue; // Quá cũ (> 24h)
        }
      }

      duePosts.push({
        id: post.id,
        machineCode: post.machineCode || '',
        machineName: post.machineName || '',
        content: post.content || '',
        mediaUrls,
        scheduledTime: post.scheduledTime || null,
        postedAt: post.postedAt || null,
        status: post.status
      });
    }

    // Ưu tiên bài cũ nhất đến giờ trước (FIFO)
    duePosts.sort((a, b) => new Date(a.scheduledTime || a.postedAt || 0) - new Date(b.scheduledTime || b.postedAt || 0));

    res.json({
      success: true,
      count: duePosts.length,
      posts: duePosts
    });
  } catch (error) {
    console.error('[Extension Due Personal Posts Error]', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// 8c. Extension Auto-Scheduler: Đánh dấu bài đã được Robot đăng xong lên Trang Cá Nhân
app.post('/api/extension/personal-posted', async (req, res) => {
  try {
    const { postId, success = true, errorMessage = '' } = req.body || {};
    if (!postId) {
      return res.status(400).json({ success: false, error: 'Thiếu postId.' });
    }

    const posts = await getPosts();
    const post = posts.find(p => p.id === postId);
    if (!post) {
      return res.status(404).json({ success: false, error: 'Không tìm thấy bài viết.' });
    }

    if (success) {
      if (post.status === 'personal_draft') {
        post.status = 'posted';
        post.postedAt = post.postedAt || new Date().toISOString();
      }
      const marker = '[PERSONAL_DONE]';
      if (!(post.lastMessage || '').includes(marker)) {
        post.lastMessage = `${post.lastMessage || 'Đã xuất bản.'} ${marker}`.trim();
      }
    } else if (errorMessage) {
      post.lastMessage = `Lỗi Robot Cá Nhân: ${errorMessage}`;
    }

    await savePosts(posts);
    await upsertPostToDb(post);

    res.json({ success: true, post });
  } catch (error) {
    console.error('[Extension Personal Posted Error]', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// 9. Trigger Post Immediately
app.post('/api/posts/:id/publish-now', async (req, res) => {
  try {
    const posts = await getPosts();
    const post = posts.find(p => p.id === req.params.id);
    if (!post) {
      return res.status(404).json({ success: false, error: 'Không tìm thấy bài viết.' });
    }

    const updatedPost = await executePost(post);
    await upsertPostToDb(updatedPost);

    if (updatedPost.status === 'failed') {
      return res.status(500).json({
        success: false,
        error: updatedPost.errorMessage || 'Lỗi đăng bài Facebook',
        post: updatedPost
      });
    }

    res.json({
      success: true,
      post: updatedPost,
      facebookPostUrl: updatedPost.fbPostUrl || updatedPost.facebookPostUrl,
      message: 'Đã thực thi đăng bài thành công!'
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// 10. Delete a Post
app.delete('/api/posts/:id', async (req, res) => {
  try {
    let posts = await getPosts();
    const initialLength = posts.length;
    posts = posts.filter(p => p.id !== req.params.id);

    if (posts.length !== initialLength) {
      await savePosts(posts);
      await deletePostFromDb(req.params.id);
      res.json({ success: true, message: 'Đã xóa bài viết khỏi danh sách.' });
    } else {
      res.status(404).json({ error: 'Không tìm thấy bài viết.' });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 11. External Cron Check Trigger (for cron-job.org / GitHub Actions / Vercel Serverless)
app.get(['/api/cron', '/api/cron-check'], async (req, res) => {
  const key = req.query.key || req.headers['authorization'];
  const expected = process.env.CRON_SECRET || 'vg_cron_2026_laptop';
  // Allow Vercel native cron (sends CRON_SECRET in header) or secret key query param
  const authHeader = req.headers['authorization'];
  const isVercelCron = authHeader === `Bearer ${expected}` || req.headers['x-vercel-cron'] === '1';

  if (!isVercelCron && key !== expected && authHeader !== `Bearer ${expected}`) {
    return res.status(401).json({ error: 'Unauthorized: Sai mã CRON_SECRET key.' });
  }

  console.log('[CronCheck] ⏰ Đã nhận tín hiệu quét tự động từ dịch vụ Cron bên ngoài!');
  try {
    await checkAndPublishDuePosts();
    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      message: 'Đã quét và xử lý đăng bài thành công!'
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ========================================================
// 12. DATA POST & CIRCULAR ENGINE API ROUTES
// ========================================================

// 12.1. Get Model Templates with Filters
app.get('/api/data-post/templates', async (req, res) => {
  try {
    const templates = await dataPostService.getModelTemplates({
      brand: req.query.brand,
      price_range: req.query.price_range || req.query.priceRange,
      status: req.query.status,
      search: req.query.search
    });
    res.json({
      success: true,
      count: templates.length,
      data: templates,
      templates
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// 12.2. Get Single Model Template by ID
app.get('/api/data-post/templates/:id', async (req, res) => {
  try {
    const template = await dataPostService.getModelTemplateById(req.params.id);
    if (!template) {
      return res.status(404).json({ success: false, error: 'Không tìm thấy Model Template.' });
    }
    res.json({ success: true, data: template, template });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// 12.3. Create Model Template
app.post('/api/data-post/templates', async (req, res) => {
  try {
    const template = await dataPostService.createModelTemplate(req.body);
    res.status(201).json({
      success: true,
      data: template,
      template,
      message: 'Đã tạo Model Template thành công!'
    });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

// 12.4. Update Model Template
app.put('/api/data-post/templates/:id', async (req, res) => {
  try {
    const updated = await dataPostService.updateModelTemplate(req.params.id, req.body);
    res.json({
      success: true,
      data: updated,
      template: updated,
      message: 'Đã cập nhật Model Template thành công!'
    });
  } catch (error) {
    const status = error.message.includes('Không tìm thấy') ? 404 : 400;
    res.status(status).json({ success: false, error: error.message });
  }
});

// 12.5. Delete Model Template
app.delete('/api/data-post/templates/:id', async (req, res) => {
  try {
    const result = await dataPostService.deleteModelTemplate(req.params.id);
    res.json(result);
  } catch (error) {
    const status = error.message.includes('Không tìm thấy') ? 404 : 400;
    res.status(status).json({ success: false, error: error.message });
  }
});

// 12.6. Smart Match Model Template from Zalo Text
app.post('/api/data-post/smart-match', async (req, res) => {
  try {
    const rawText = req.body.raw_text !== undefined ? req.body.raw_text : req.body.rawText;
    const result = await dataPostService.smartMatchTemplate(rawText);
    res.json({ success: true, ...result });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// 12.7. Get Circular Queue
app.get('/api/data-post/queue', async (req, res) => {
  try {
    const queue = await dataPostService.getCircularQueue();
    res.json({
      success: true,
      count: queue.length,
      data: queue
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// 12.8. Enqueue Circular Post
app.post('/api/data-post/queue', async (req, res) => {
  try {
    const result = await dataPostService.enqueueCircularPost(req.body);
    res.status(201).json({
      success: true,
      queue_id: result.queue_id,
      status: result.status,
      data: result.data,
      message: 'Đã đưa bài vào hàng đợi tuần hoàn thành công!'
    });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

// 12.9. Delete Circular Queue Item
app.delete('/api/data-post/queue/:id', async (req, res) => {
  try {
    const result = await dataPostService.deleteCircularQueueItem(req.params.id);
    res.json(result);
  } catch (error) {
    const status = error.message.includes('Không tìm thấy') ? 404 : 400;
    res.status(status).json({ success: false, error: error.message });
  }
});

// 12.10. Trigger Circular Post Immediately (Dual Route Alias)
app.post(['/api/data-post/trigger-circular', '/api/data-post/queue/trigger-post'], async (req, res) => {
  try {
    const result = await dataPostService.triggerCircularPost(req.body);
    res.json(result);
  } catch (error) {
    const status = (error.message.includes('Không tìm thấy') || error.message.includes('Vui lòng') || error.message.includes('thiếu')) ? 400 : 500;
    res.status(status).json({ success: false, error: error.message });
  }
});

// ======================== STOREFRONT API (SHOP BÁN LAPTOP) ========================
function getOrdersFilePath() {
  const localPath = path.join(__dirname, 'data', 'orders.json');
  if (!process.env.VERCEL) return localPath;
  const tmpPath = path.join('/tmp', 'orders.json');
  if (!fs.existsSync(tmpPath) && fs.existsSync(localPath)) {
    try { fs.copyFileSync(localPath, tmpPath); } catch (e) {}
  }
  return tmpPath;
}

function loadOrders() {
  try {
    const p = getOrdersFilePath();
    if (!fs.existsSync(p)) return [];
    const raw = fs.readFileSync(p, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

function saveOrders(orders) {
  const p = getOrdersFilePath();
  const dir = path.dirname(p);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(p, JSON.stringify(orders, null, 2), 'utf8');
}

function parsePriceToVnd(rawPrice, content = '') {
  const src = String(rawPrice || content || '');
  const m = src.match(/(?:giá(?:\s*(?:công khai|bán|chỉ|từ|ưu đãi))?\s*[:\-]?\s*)?(\d+(?:[.,]\d+)?)\s*(?:triệu|tr\b|trieu|m\b)/i);
  if (m) {
    const num = parseFloat(m[1].replace(',', '.'));
    if (Number.isFinite(num) && num >= 1 && num <= 80) {
      const vnd = Math.round(num * 1000000);
      return {
        priceNumeric: vnd,
        priceDisplay: `${vnd.toLocaleString('vi-VN')}₫`
      };
    }
  }
  return { priceNumeric: 0, priceDisplay: 'Liên hệ' };
}

function detectLaptopBrand(text) {
  const t = String(text || '').toLowerCase();
  if (t.includes('thinkpad') || t.includes('lenovo')) return 'ThinkPad';
  if (t.includes('dell') || t.includes('latitude') || t.includes('precision') || t.includes('xps') || t.includes('inspiron')) return 'Dell';
  if (t.includes('hp ') || t.includes('elitebook') || t.includes('probook') || t.includes('envy') || t.includes('pavilion')) return 'HP';
  if (t.includes('surface')) return 'Surface';
  if (t.includes('toshiba') || t.includes('dynabook')) return 'Toshiba';
  if (t.includes('vaio') || t.includes('sony')) return 'Vaio';
  if (t.includes('macbook') || t.includes('apple')) return 'MacBook';
  if (t.includes('asus')) return 'Asus';
  if (t.includes('acer')) return 'Acer';
  return 'Laptop Nhật';
}

function extractShopSpecs(text, fallbackName = '') {
  const full = `${fallbackName}\n${text || ''}`;
  const cpuMatch = full.match(/\b((?:Intel\s*)?Core\s*(?:Ultra\s*\d+|i[3579](?:-\d{4,5}[A-Za-z]*)?)|AMD\s*Ryzen\s*[3579](?:\s*(?:PRO\s*)?\d{4}[A-Za-z]*)?|Ryzen\s*[3579]\s*\d{4}[A-Za-z]*|i[3579]-\d{4,5}[A-Za-z]*)\b/i);
  const ramMatch = full.match(/\b(?:RAM\s*[:\-]?\s*)?(4|8|16|32|64)\s*GB\b/i);
  const ssdMatch = full.match(/\b(?:SSD\s*(?:NVMe)?\s*[:\-]?\s*)?(128|256|512|1000)\s*GB|\b1\s*TB\b/i);
  const screenMatch = full.match(/\b(12\.5|13\.3|13\.5|14|15\.6|17\.3)\s*(?:inch|")/i);
  const isTouch = /(cảm ứng|touch|x360|xoay\s*gập|2\s*in\s*1)/i.test(full);
  const isWorkstation = /(precision|xps|card rời|đồ họa|render|workstation|quadro|rtx|gtx)/i.test(full);

  let category = 'van-phong';
  if (isWorkstation) category = 'do-hoa';
  else if (isTouch) category = 'cam-ung';
  else if (screenMatch && parseFloat(screenMatch[1]) <= 13.5) category = 'mong-nhe';

  return {
    cpu: cpuMatch ? cpuMatch[1].replace(/\s+/g, ' ').trim() : '',
    ram: ramMatch ? `${ramMatch[1]}GB` : '',
    ssd: ssdMatch ? (ssdMatch[0].toLowerCase().includes('1tb') || ssdMatch[0].includes('1000') ? '1TB SSD' : `${ssdMatch[1]}GB SSD`) : '',
    screen: screenMatch ? `${screenMatch[1]}"` : '',
    isTouch,
    isWorkstation,
    category
  };
}

function cleanProductTitle(post) {
  const name = String(post.machineName || '').trim();
  if (name && !/^Laptop\s*#?\d*$/i.test(name) && !name.includes('<script') && !/cấu hình chi tiết/i.test(name)) {
    return name;
  }
  const lines = String(post.content || '').split('\n').map(s => s.trim()).filter(Boolean);
  for (const line of lines) {
    const codeMatch = line.match(/MÃ\s*#?[A-Z0-9-]+\s*[:\-—.]+\s*(.+)$/i);
    if (codeMatch && codeMatch[1]) {
      const candidate = codeMatch[1].replace(/[^\p{L}\p{N}\s\-\/().+]+/gu, ' ').replace(/\s+/g, ' ').trim();
      if (candidate.length >= 4 && !/cấu hình chi tiết/i.test(candidate)) {
        return candidate.slice(0, 90);
      }
    }
  }
  for (const line of lines) {
    const cleaned = line
      .replace(/^[^\p{L}\p{N}\[]+/gu, '')
      .replace(/\[[^\]]*\]\s*[-—:]?\s*/g, '')
      .replace(/^(?:MÃ|CODE)\s*#?[A-Z0-9-]+\s*[:\-—.]*\s*/i, '')
      .replace(/[^\p{L}\p{N}\s\-\/().+]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (
      cleaned.length >= 6 &&
      !/^(giá|cấu hình|quà tặng|bảo hành|hotline|liên hệ|cam kết|tình trạng)/i.test(cleaned)
    ) {
      return cleaned.slice(0, 90);
    }
  }
  return `Laptop Tuyển Chọn #${post.machineCode || ''}`.trim();
}

app.get('/api/shop/products', async (req, res) => {
  try {
    const [posts, templates] = await Promise.all([
      getPosts(),
      dataPostService.getModelTemplates({}).catch(() => [])
    ]);

    const products = [];
    const seenCodes = new Set();
    const blockedCodePattern = /^(test|challenger|circular|vip|<script)/i;

    for (const p of (posts || [])) {
      if (!p || !p.content) continue;
      const code = String(p.machineCode || '').trim();
      if (!code || blockedCodePattern.test(code) || code.includes('<')) continue;
      if (p.content.includes('<script')) continue;

      const media = Array.isArray(p.mediaFiles) ? p.mediaFiles : [];
      const images = media
        .map(m => (typeof m === 'string' ? m : (m.url || m.path || '')))
        .filter(u => u && u.startsWith('http') && !/\.(mp4|mov|webm)(\?|$)/i.test(u));
      if (images.length === 0) continue;

      const normCode = code.toUpperCase();
      if (seenCodes.has(normCode)) continue;
      seenCodes.add(normCode);

      const title = cleanProductTitle(p);
      const { priceNumeric, priceDisplay } = parsePriceToVnd(p.price, p.content);
      const brand = detectLaptopBrand(`${title}\n${p.content}`);
      const specs = extractShopSpecs(p.content, title);

      products.push({
        id: p.id,
        machineCode: normCode,
        title,
        brand,
        category: specs.category,
        priceNumeric,
        priceDisplay,
        cpu: specs.cpu,
        ram: specs.ram,
        ssd: specs.ssd,
        screen: specs.screen,
        isTouch: specs.isTouch,
        images,
        description: p.content,
        inQueue: p.status === 'queued',
        updatedAt: p.createdAt || p.scheduledTime || ''
      });
    }

    for (const t of (templates || [])) {
      if (!t || t.status === 'paused' || String(t.model_name || '').includes('<script')) continue;
      const images = (Array.isArray(t.media_files) ? t.media_files : [])
        .map(m => (typeof m === 'string' ? m : (m.url || '')))
        .filter(u => u && u.startsWith('http'));
      if (images.length === 0) continue;

      const code = `TPL-${String(t.model_name || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 8).toUpperCase()}`;
      if (seenCodes.has(code)) continue;
      seenCodes.add(code);

      const { priceNumeric, priceDisplay } = parsePriceToVnd(t.price_display, `${t.price_min || ''} triệu`);
      products.push({
        id: t.id,
        machineCode: code,
        title: t.model_name,
        brand: t.brand || detectLaptopBrand(t.model_name),
        category: t.touchscreen ? 'cam-ung' : 'van-phong',
        priceNumeric,
        priceDisplay: t.price_display || priceDisplay,
        cpu: t.cpu || '',
        ram: t.ram || '',
        ssd: t.ssd || '',
        screen: t.screen || '',
        isTouch: Boolean(t.touchscreen),
        images,
        description: t.base_prompt || `${t.model_name} — ${t.cpu || ''} / ${t.ram || ''} / ${t.ssd || ''}`,
        inQueue: false,
        updatedAt: t.updated_at || ''
      });
    }

    res.json({
      success: true,
      count: products.length,
      hotline: '0876637806',
      shopName: 'Laptop Vương Gia',
      products
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message, products: [] });
  }
});

app.get('/api/shop/orders', async (req, res) => {
  try {
    const orders = loadOrders();
    res.json({ success: true, count: orders.length, orders });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post('/api/shop/orders', async (req, res) => {
  try {
    const {
      customerName = '',
      customerPhone = '',
      customerAddress = '',
      paymentMethod = 'bank_deposit_qr',
      note = '',
      items = []
    } = req.body || {};

    const cleanName = String(customerName).trim();
    const cleanPhone = String(customerPhone).trim();
    if (!cleanName || cleanPhone.length < 8) {
      return res.status(400).json({ success: false, error: 'Vui lòng nhập đầy đủ Họ tên và Số điện thoại liên hệ.' });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, error: 'Giỏ hàng đang trống.' });
    }

    const subtotal = items.reduce((sum, it) => sum + (Number(it.priceNumeric) || 0) * Math.max(1, Number(it.qty) || 1), 0);
    const depositAmount = paymentMethod === 'bank_deposit_qr'
      ? Math.min(subtotal > 0 ? subtotal : 500000, 500000 * items.reduce((s, it) => s + Math.max(1, Number(it.qty) || 1), 0))
      : 0;

    const orderCode = `VG${String(Date.now()).slice(-6)}`;
    const settings = await getSettings().catch(() => ({}));
    const bankId = settings.bankId || process.env.SHOP_BANK_ID || '';
    const bankAccountNo = settings.bankAccountNo || process.env.SHOP_BANK_ACCOUNT || '';
    const bankAccountName = settings.bankAccountName || process.env.SHOP_BANK_NAME || 'LAPTOP VUONG GIA';

    const qrUrl = (bankId && bankAccountNo && depositAmount > 0)
      ? `https://img.vietqr.io/image/${encodeURIComponent(bankId)}-${encodeURIComponent(bankAccountNo)}-compact2.png?amount=${depositAmount}&addInfo=${encodeURIComponent(orderCode + ' ' + cleanPhone)}&accountName=${encodeURIComponent(bankAccountName)}`
      : null;

    const order = {
      id: `ord_${Date.now()}`,
      orderCode,
      customerName: cleanName,
      customerPhone: cleanPhone,
      customerAddress: String(customerAddress).trim(),
      paymentMethod,
      note: String(note).trim(),
      items: items.map(it => ({
        id: it.id,
        machineCode: it.machineCode,
        title: it.title,
        priceNumeric: Number(it.priceNumeric) || 0,
        priceDisplay: it.priceDisplay || 'Liên hệ',
        qty: Math.max(1, Number(it.qty) || 1)
      })),
      subtotal,
      depositAmount,
      qrUrl,
      status: 'pending_confirmation',
      createdAt: new Date().toISOString()
    };

    const orders = loadOrders();
    orders.unshift(order);
    saveOrders(orders.slice(0, 200));

    if (settings.telegramChatId) {
      const itemLines = order.items.map(i => `• #${i.machineCode} — ${i.title} (${i.priceDisplay}) x${i.qty}`).join('\n');
      sendTelegramMessage(
        settings.telegramChatId,
        `🛒 <b>ĐƠN HÀNG MỚI [${orderCode}]</b>\n👤 Khách: ${cleanName}\n📞 SĐT: ${cleanPhone}\n📍 Địa chỉ: ${order.customerAddress || 'Chưa nhập'}\n💳 Hình thức: ${paymentMethod === 'bank_deposit_qr' ? `Đặt cọc QR (${depositAmount.toLocaleString('vi-VN')}₫)` : 'COD / Nhận tại shop'}\n\n${itemLines}`
      ).catch(() => {});
    }

    res.status(201).json({ success: true, order });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Start Server and Scheduler if running as standalone Node process
if (require.main === module) {
  startScheduler();
  app.listen(PORT, () => {
    console.log(`=======================================================`);
    console.log(`🚀 Hệ thống Autopost Laptop Zalo -> Facebook đang chạy!`);
    console.log(`🌐 Truy cập giao diện tại: http://localhost:${PORT}`);
    console.log(`=======================================================`);
  });
}

module.exports = app;
