/**
 * LAPTOP VƯƠNG GIA // STOREFRONT CLIENT (Clean Daylight)
 */

let allShopProducts = [];
let filteredProducts = [];
let activeBrand = 'ALL';
let cart = [];
let currentDetailProduct = null;

try {
  const savedCart = localStorage.getItem('vg_shop_cart');
  if (savedCart) {
    const parsed = JSON.parse(savedCart);
    if (Array.isArray(parsed)) cart = parsed;
  }
} catch (e) {}

// ======================== SLIDE 0 ("DESIGN BY VUONGGIA") ========================
function closeSlide0() {
  const modal = document.getElementById('slide0Modal');
  if (!modal) return;
  modal.style.opacity = '0';
  setTimeout(() => modal.classList.add('hidden'), 260);
}

function toggleSlide0Card(showCard) {
  const card = document.getElementById('slide0Card');
  const minimal = document.getElementById('slide0MinimalControls');
  if (!card || !minimal) return;
  if (showCard) {
    card.classList.remove('hidden');
    minimal.classList.add('hidden');
  } else {
    card.classList.add('hidden');
    minimal.classList.remove('hidden');
  }
}

function copySlide0Contact(text, btn) {
  navigator.clipboard?.writeText(text).then(() => {
    const prev = btn.innerText;
    btn.innerText = 'ĐÃ COPY';
    setTimeout(() => { btn.innerText = prev; }, 1400);
  }).catch(() => {});
}

document.addEventListener('keydown', (e) => {
  const modal = document.getElementById('slide0Modal');
  if (modal && !modal.classList.contains('hidden')) {
    if (e.key === 'ArrowRight' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      closeSlide0();
    }
    return;
  }
  if (e.key === 'Escape') {
    closeProductDetail();
    closeCartDrawer();
  }
});

// ======================== UTILITIES ========================
function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showShopToast(msg, type = 'success') {
  const wrap = document.getElementById('shopToastContainer');
  if (!wrap) return;
  const el = document.createElement('div');
  const color = type === 'error'
    ? 'bg-[#FEF2F2] border-[#FECACA] text-[#991B1B]'
    : 'bg-[#0F172A] border-[#0F172A] text-white';
  el.className = `pointer-events-auto px-4 py-2.5 rounded-lg border shadow-lg text-xs font-semibold ${color}`;
  el.textContent = msg;
  wrap.appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

function saveCart() {
  try { localStorage.setItem('vg_shop_cart', JSON.stringify(cart)); } catch (e) {}
  updateCartBadge();
}

function updateCartBadge() {
  const badge = document.getElementById('cartBadgeCount');
  if (!badge) return;
  const totalQty = cart.reduce((s, i) => s + (i.qty || 1), 0);
  badge.textContent = String(totalQty);
}

// ======================== LOAD CATALOG ========================
async function loadShopProducts() {
  try {
    const res = await fetch('/api/shop/products');
    const data = await res.json();
    allShopProducts = Array.isArray(data.products) ? data.products : [];
    const totalEl = document.getElementById('heroTotalCount');
    if (totalEl) totalEl.textContent = `${allShopProducts.length}+`;
    renderHeroFeatured();
    applyShopFilters();
  } catch (err) {
    const countEl = document.getElementById('catalogResultCount');
    if (countEl) countEl.textContent = 'Không tải được danh sách máy. Vui lòng thử lại.';
  }
}

function renderHeroFeatured() {
  const box = document.getElementById('heroFeaturedBox');
  if (!box) return;
  const featured = allShopProducts.find(p => p.priceNumeric > 0 && p.images.length >= 2) || allShopProducts[0];
  if (!featured) {
    box.innerHTML = `<div class="border border-[#E2E8F0] rounded-xl p-8 text-center text-sm text-[#475569] bg-[#F8FAFC]">Kho máy đang được cập nhật liên tục từ Zalo.</div>`;
    return;
  }

  const specsLine = [featured.cpu, featured.ram, featured.ssd, featured.screen].filter(Boolean).join(' · ') || 'Cấu hình tuyển chọn Nhật Bản';
  box.innerHTML = `
    <div class="border border-[#E2E8F0] rounded-xl overflow-hidden bg-white shadow-sm">
      <div class="aspect-[4/3] bg-[#F1F5F9] overflow-hidden cursor-pointer" onclick="openProductDetail('${escapeHtml(featured.id)}')">
        <img src="${escapeHtml(featured.images[0])}" alt="${escapeHtml(featured.title)}" class="w-full h-full object-cover hover:scale-[1.02] transition-transform duration-300" />
      </div>
      <div class="p-4 border-t border-[#E2E8F0] flex items-center justify-between gap-3">
        <div class="min-w-0">
          <div class="flex items-center gap-2">
            <span class="vg-pill font-mono-num">#${escapeHtml(featured.machineCode)}</span>
            <span class="text-sm font-extrabold font-mono-num text-[#059669]">${escapeHtml(featured.priceDisplay)}</span>
          </div>
          <div class="text-sm font-bold text-[#0F172A] truncate mt-1">${escapeHtml(featured.title)}</div>
          <div class="text-xs text-[#475569] truncate mt-0.5">${escapeHtml(specsLine)}</div>
        </div>
        <button type="button" onclick="openProductDetail('${escapeHtml(featured.id)}')" class="vg-btn vg-btn-secondary vg-btn-sm shrink-0">Xem máy</button>
      </div>
    </div>
  `;
}

// ======================== FILTERS & RENDER GRID ========================
function syncMobileSearch(val) {
  const desktop = document.getElementById('shopSearchInput');
  if (desktop) desktop.value = val;
  applyShopFilters();
}

function setBrandFilter(brand) {
  activeBrand = brand;
  document.querySelectorAll('#brandFilterGroup button').forEach(btn => {
    const isMatch = btn.getAttribute('data-brand') === brand;
    btn.classList.toggle('vg-pill-primary', isMatch);
  });
  applyShopFilters();
}

function resetShopFilters() {
  activeBrand = 'ALL';
  const dSearch = document.getElementById('shopSearchInput');
  const mSearch = document.getElementById('shopSearchInputMobile');
  const priceSel = document.getElementById('priceFilterSelect');
  const catSel = document.getElementById('categoryFilterSelect');
  const sortSel = document.getElementById('sortSelect');
  if (dSearch) dSearch.value = '';
  if (mSearch) mSearch.value = '';
  if (priceSel) priceSel.value = 'ALL';
  if (catSel) catSel.value = 'ALL';
  if (sortSel) sortSel.value = 'newest';
  setBrandFilter('ALL');
}

function applyShopFilters() {
  const query = (document.getElementById('shopSearchInput')?.value || '').trim().toLowerCase();
  const priceBand = document.getElementById('priceFilterSelect')?.value || 'ALL';
  const cat = document.getElementById('categoryFilterSelect')?.value || 'ALL';
  const sortBy = document.getElementById('sortSelect')?.value || 'newest';

  filteredProducts = allShopProducts.filter(p => {
    if (activeBrand !== 'ALL') {
      if (activeBrand === 'Toshiba') {
        if (p.brand !== 'Toshiba' && p.brand !== 'Vaio') return false;
      } else if (p.brand !== activeBrand) {
        return false;
      }
    }

    if (priceBand !== 'ALL') {
      if (!p.priceNumeric) return false;
      if (priceBand === 'under_5' && p.priceNumeric >= 5000000) return false;
      if (priceBand === '5_to_8' && (p.priceNumeric < 5000000 || p.priceNumeric > 8000000)) return false;
      if (priceBand === '8_to_12' && (p.priceNumeric <= 8000000 || p.priceNumeric > 12000000)) return false;
      if (priceBand === 'above_12' && p.priceNumeric <= 12000000) return false;
    }

    if (cat !== 'ALL' && p.category !== cat) return false;

    if (query) {
      const hay = `${p.machineCode} ${p.title} ${p.brand} ${p.cpu} ${p.ram} ${p.ssd} ${p.description}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  if (sortBy === 'price_asc') {
    filteredProducts.sort((a, b) => (a.priceNumeric || 999999999) - (b.priceNumeric || 999999999));
  } else if (sortBy === 'price_desc') {
    filteredProducts.sort((a, b) => (b.priceNumeric || 0) - (a.priceNumeric || 0));
  }

  const hasFilter = activeBrand !== 'ALL' || priceBand !== 'ALL' || cat !== 'ALL' || Boolean(query);
  document.getElementById('resetFilterBtn')?.classList.toggle('hidden', !hasFilter);

  const countEl = document.getElementById('catalogResultCount');
  if (countEl) {
    countEl.textContent = `Hiển thị ${filteredProducts.length} / ${allShopProducts.length} mẫu laptop sẵn ảnh`;
  }

  renderProductGrid();
}

function renderProductGrid() {
  const grid = document.getElementById('productGrid');
  const empty = document.getElementById('productEmptyState');
  if (!grid || !empty) return;

  if (filteredProducts.length === 0) {
    grid.innerHTML = '';
    empty.classList.remove('hidden');
    return;
  }

  empty.classList.add('hidden');
  grid.innerHTML = filteredProducts.map(p => {
    const specs = [p.cpu, p.ram, p.ssd, p.screen].filter(Boolean).join(' · ') || 'Xem chi tiết cấu hình';
    return `
      <article class="bg-white border border-[#E2E8F0] rounded-xl overflow-hidden flex flex-col hover:border-[#CBD5E1] transition-colors">
        <div class="relative aspect-[4/3] bg-[#F1F5F9] overflow-hidden cursor-pointer" onclick="openProductDetail('${escapeHtml(p.id)}')">
          <img src="${escapeHtml(p.images[0])}" alt="${escapeHtml(p.title)}" class="w-full h-full object-cover hover:scale-[1.03] transition-transform duration-300" loading="lazy" />
          <span class="absolute top-2.5 left-2.5 bg-[#0F172A]/85 text-white text-[11px] font-mono-num font-bold px-2 py-0.5 rounded">#${escapeHtml(p.machineCode)}</span>
          ${p.images.length > 1 ? `<span class="absolute bottom-2.5 right-2.5 bg-white/95 text-[#0F172A] text-[11px] font-mono-num font-semibold px-2 py-0.5 rounded border border-[#E2E8F0]">${p.images.length} ảnh</span>` : ''}
        </div>

        <div class="p-4 flex-1 flex flex-col justify-between gap-3">
          <div>
            <div class="flex items-center justify-between gap-2">
              <span class="text-[11px] font-bold uppercase tracking-wider text-[#2563EB]">${escapeHtml(p.brand)}</span>
              <span class="text-sm font-extrabold font-mono-num text-[#059669]">${escapeHtml(p.priceDisplay)}</span>
            </div>
            <h3 onclick="openProductDetail('${escapeHtml(p.id)}')" class="text-sm font-bold text-[#0F172A] line-clamp-2 mt-1 cursor-pointer hover:text-[#2563EB] transition-colors">${escapeHtml(p.title)}</h3>
            <p class="text-xs text-[#475569] line-clamp-1 mt-1">${escapeHtml(specs)}</p>
          </div>

          <div class="grid grid-cols-2 gap-2 pt-2 border-t border-[#E2E8F0]">
            <button type="button" onclick="openProductDetail('${escapeHtml(p.id)}')" class="vg-btn vg-btn-secondary vg-btn-sm">Chi tiết</button>
            <button type="button" onclick="addToCart('${escapeHtml(p.id)}')" class="vg-btn vg-btn-primary vg-btn-sm">Thêm giỏ</button>
          </div>
        </div>
      </article>
    `;
  }).join('');
}

// ======================== PRODUCT DETAIL MODAL ========================
function openProductDetail(productId) {
  const p = allShopProducts.find(x => x.id === productId);
  if (!p) return;
  currentDetailProduct = p;

  document.getElementById('detailCodeBadge').textContent = `#${p.machineCode}`;
  document.getElementById('detailBrandBadge').textContent = p.brand;
  document.getElementById('detailTitle').textContent = p.title;
  document.getElementById('detailPrice').textContent = p.priceDisplay;
  document.getElementById('detailDescription').textContent = p.description || '';

  const mainImg = document.getElementById('detailMainImage');
  mainImg.src = p.images[0] || '';

  const thumbs = document.getElementById('detailThumbs');
  thumbs.innerHTML = p.images.map((url, idx) => `
    <button type="button" onclick="document.getElementById('detailMainImage').src='${escapeHtml(url)}'" class="w-16 h-16 rounded-lg overflow-hidden border border-[#CBD5E1] shrink-0 hover:border-[#2563EB] cursor-pointer">
      <img src="${escapeHtml(url)}" alt="Ảnh ${idx + 1}" class="w-full h-full object-cover" />
    </button>
  `).join('');

  const specsRows = [
    ['Vi xử lý (CPU)', p.cpu || 'Chuẩn Nhật'],
    ['Bộ nhớ RAM', p.ram || 'Theo máy'],
    ['Ổ cứng SSD', p.ssd || 'NVMe tốc độ cao'],
    ['Màn hình', p.screen ? `${p.screen}${p.isTouch ? ' (Cảm ứng)' : ''}` : (p.isTouch ? 'Cảm ứng' : 'Sắc nét')]
  ];
  document.getElementById('detailSpecsGrid').innerHTML = specsRows.map(([k, v]) => `
    <div class="p-2.5 bg-[#F8FAFC] border border-[#E2E8F0] rounded-lg">
      <div class="text-[11px] text-[#64748B]">${escapeHtml(k)}</div>
      <div class="text-xs font-bold text-[#0F172A] mt-0.5">${escapeHtml(v)}</div>
    </div>
  `).join('');

  document.getElementById('detailAddToCartBtn').onclick = () => addToCart(p.id);
  document.getElementById('detailBuyNowBtn').onclick = () => {
    addToCart(p.id, true);
    closeProductDetail();
    openCartDrawer();
  };

  document.getElementById('productDetailModal').classList.remove('hidden');
}

function closeProductDetail() {
  document.getElementById('productDetailModal')?.classList.add('hidden');
}

// ======================== CART & CHECKOUT DRAWER ========================
function addToCart(productId, silent = false) {
  const p = allShopProducts.find(x => x.id === productId);
  if (!p) return;
  const existing = cart.find(c => c.id === productId);
  if (existing) {
    existing.qty = (existing.qty || 1) + 1;
  } else {
    cart.push({
      id: p.id,
      machineCode: p.machineCode,
      title: p.title,
      priceNumeric: p.priceNumeric,
      priceDisplay: p.priceDisplay,
      image: p.images[0] || '',
      qty: 1
    });
  }
  saveCart();
  if (!silent) showShopToast(`Đã thêm #${p.machineCode} vào giỏ hàng!`);
}

function updateCartQty(productId, delta) {
  const item = cart.find(c => c.id === productId);
  if (!item) return;
  item.qty = (item.qty || 1) + delta;
  if (item.qty <= 0) {
    cart = cart.filter(c => c.id !== productId);
  }
  saveCart();
  renderCartDrawer();
}

function openCartDrawer() {
  renderCartDrawer();
  document.getElementById('cartDrawerBackdrop')?.classList.remove('hidden');
}

function closeCartDrawer() {
  document.getElementById('cartDrawerBackdrop')?.classList.add('hidden');
}

function renderCartDrawer(confirmedOrder = null) {
  const body = document.getElementById('cartDrawerBody');
  const footer = document.getElementById('cartDrawerFooter');
  if (!body || !footer) return;

  if (confirmedOrder) {
    const transferNote = `${confirmedOrder.orderCode} ${confirmedOrder.customerPhone}`;
    body.innerHTML = `
      <div class="p-4 bg-[#ECFDF5] border border-[#A7F3D0] rounded-xl space-y-1.5">
        <div class="text-sm font-extrabold text-[#065F46]">Đặt đơn thành công — Mã ${escapeHtml(confirmedOrder.orderCode)}</div>
        <p class="text-xs text-[#065F46]">Shop đã nhận thông tin đặt máy của <strong>${escapeHtml(confirmedOrder.customerName)}</strong> (${escapeHtml(confirmedOrder.customerPhone)}).</p>
      </div>

      ${confirmedOrder.paymentMethod === 'bank_deposit_qr' ? `
        <div class="border border-[#E2E8F0] rounded-xl p-4 space-y-3 bg-white">
          <div class="text-sm font-bold text-[#0F172A]">Thanh toán cọc giữ máy: <span class="font-mono-num text-[#059669]">${confirmedOrder.depositAmount.toLocaleString('vi-VN')}₫</span></div>
          ${confirmedOrder.qrUrl ? `
            <div class="flex justify-center bg-[#F8FAFC] p-3 rounded-lg border border-[#E2E8F0]">
              <img src="${escapeHtml(confirmedOrder.qrUrl)}" alt="Mã QR đặt cọc" class="w-56 h-auto rounded" />
            </div>
          ` : `
            <div class="p-3 bg-[#FFFBEB] border border-[#FDE68A] rounded-lg text-xs text-[#92400E]">
              Nhắn mã đơn <strong class="font-mono-num">${escapeHtml(confirmedOrder.orderCode)}</strong> qua Zalo <strong>0876637806</strong> để nhận số tài khoản / mã QR cọc giữ máy ngay lập tức.
            </div>
          `}
          <div class="text-xs text-[#475569] flex items-center justify-between gap-2 bg-[#F8FAFC] p-2.5 rounded-lg border border-[#E2E8F0]">
            <span>Nội dung CK: <strong class="font-mono-num text-[#0F172A]">${escapeHtml(transferNote)}</strong></span>
            <button type="button" onclick="navigator.clipboard?.writeText('${escapeHtml(transferNote)}'); showShopToast('Đã sao chép nội dung CK!')" class="text-[#2563EB] font-bold hover:underline shrink-0">Copy</button>
          </div>
        </div>
      ` : `
        <div class="p-4 border border-[#E2E8F0] rounded-xl text-xs text-[#334155]">
          Hình thức: <strong>Kiểm tra máy &amp; thanh toán khi nhận hàng (COD)</strong>. Hotline <strong>0876637806</strong> sẽ liên hệ xác nhận trong ít phút.
        </div>
      `}

      <div class="space-y-2">
        <div class="text-xs font-bold text-[#0F172A]">Danh sách máy đã đặt</div>
        ${confirmedOrder.items.map(it => `
          <div class="flex items-center justify-between text-xs p-2.5 bg-[#F8FAFC] border border-[#E2E8F0] rounded-lg">
            <span><strong>#${escapeHtml(it.machineCode)}</strong> · ${escapeHtml(it.title)} (x${it.qty})</span>
            <span class="font-mono-num font-bold text-[#059669]">${escapeHtml(it.priceDisplay)}</span>
          </div>
        `).join('')}
      </div>
    `;
    footer.innerHTML = `
      <a href="https://zalo.me/0876637806" target="_blank" class="vg-btn vg-btn-primary w-full">Nhắn Zalo xác nhận đơn (${escapeHtml(confirmedOrder.orderCode)})</a>
      <button type="button" onclick="closeCartDrawer()" class="vg-btn vg-btn-secondary w-full">Tiếp tục xem máy</button>
    `;
    return;
  }

  if (cart.length === 0) {
    body.innerHTML = `
      <div class="py-16 text-center space-y-2">
        <div class="text-sm font-bold text-[#0F172A]">Giỏ hàng của bạn đang trống</div>
        <p class="text-xs text-[#475569]">Chọn một mẫu laptop ưng ý để đặt giữ máy hoặc thanh toán cọc QR.</p>
      </div>
    `;
    footer.innerHTML = `<button type="button" onclick="closeCartDrawer()" class="vg-btn vg-btn-secondary w-full">Xem kho máy</button>`;
    return;
  }

  const subtotal = cart.reduce((s, it) => s + (Number(it.priceNumeric) || 0) * (it.qty || 1), 0);
  body.innerHTML = `
    <div class="space-y-2.5">
      ${cart.map(it => `
        <div class="flex items-center gap-3 p-3 border border-[#E2E8F0] rounded-xl bg-white">
          <img src="${escapeHtml(it.image)}" alt="${escapeHtml(it.title)}" class="w-16 h-16 rounded-lg object-cover border border-[#E2E8F0] shrink-0" />
          <div class="flex-1 min-w-0">
            <div class="text-xs font-mono-num font-bold text-[#2563EB]">#${escapeHtml(it.machineCode)}</div>
            <div class="text-xs font-bold text-[#0F172A] truncate">${escapeHtml(it.title)}</div>
            <div class="text-xs font-extrabold font-mono-num text-[#059669] mt-0.5">${escapeHtml(it.priceDisplay)}</div>
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            <button type="button" onclick="updateCartQty('${escapeHtml(it.id)}', -1)" class="w-7 h-7 rounded border border-[#CBD5E1] text-xs font-bold hover:bg-[#F1F5F9]">-</button>
            <span class="font-mono-num text-xs font-bold w-5 text-center">${it.qty || 1}</span>
            <button type="button" onclick="updateCartQty('${escapeHtml(it.id)}', 1)" class="w-7 h-7 rounded border border-[#CBD5E1] text-xs font-bold hover:bg-[#F1F5F9]">+</button>
          </div>
        </div>
      `).join('')}
    </div>

    <form id="checkoutOrderForm" onsubmit="submitShopOrder(event)" class="space-y-3 pt-3 border-t border-[#E2E8F0]">
      <div class="text-xs font-extrabold text-[#0F172A] uppercase tracking-wider">Thông tin nhận máy</div>
      <input type="text" id="ordName" required placeholder="Họ và tên *" class="vg-input text-sm py-2" />
      <input type="tel" id="ordPhone" required placeholder="Số điện thoại / Zalo *" class="vg-input text-sm py-2" />
      <input type="text" id="ordAddress" placeholder="Địa chỉ giao máy (hoặc ghi chú xem tại shop)" class="vg-input text-sm py-2" />
      <div class="space-y-1.5 text-xs">
        <label class="flex items-center gap-2 p-2.5 border border-[#E2E8F0] rounded-lg cursor-pointer hover:bg-[#F8FAFC]">
          <input type="radio" name="ordPayment" value="bank_deposit_qr" checked class="accent-[#2563EB]" />
          <span><strong>Đặt cọc QR giữ máy (500.000₫)</strong> — ưu tiên giữ đúng mã</span>
        </label>
        <label class="flex items-center gap-2 p-2.5 border border-[#E2E8F0] rounded-lg cursor-pointer hover:bg-[#F8FAFC]">
          <input type="radio" name="ordPayment" value="cod" class="accent-[#2563EB]" />
          <span><strong>Thanh toán khi nhận hàng (COD)</strong> / kiểm tra trực tiếp</span>
        </label>
      </div>
      <textarea id="ordNote" rows="2" placeholder="Ghi chú thêm (nâng RAM/SSD, giờ nhận máy...)" class="vg-textarea text-xs"></textarea>
    </form>
  `;

  footer.innerHTML = `
    <div class="flex items-center justify-between text-sm">
      <span class="font-semibold text-[#475569]">Tạm tính</span>
      <span class="font-extrabold font-mono-num text-[#0F172A]">${subtotal > 0 ? subtotal.toLocaleString('vi-VN') + '₫' : 'Liên hệ báo giá'}</span>
    </div>
    <button type="submit" form="checkoutOrderForm" id="submitOrderBtn" class="vg-btn vg-btn-primary w-full py-3">Xác nhận đặt đơn</button>
  `;
}

async function submitShopOrder(e) {
  e.preventDefault();
  const btn = document.getElementById('submitOrderBtn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Đang tạo đơn hàng...';
  }

  try {
    const paymentMethod = document.querySelector('input[name="ordPayment"]:checked')?.value || 'bank_deposit_qr';
    const payload = {
      customerName: document.getElementById('ordName')?.value || '',
      customerPhone: document.getElementById('ordPhone')?.value || '',
      customerAddress: document.getElementById('ordAddress')?.value || '',
      note: document.getElementById('ordNote')?.value || '',
      paymentMethod,
      items: cart
    };

    const res = await fetch('/api/shop/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const json = await res.json();
    if (!res.ok || !json.success || !json.order) {
      throw new Error(json.error || `HTTP ${res.status}`);
    }

    cart = [];
    saveCart();
    renderCartDrawer(json.order);
    showShopToast(`Đã tạo đơn hàng ${json.order.orderCode}!`);
  } catch (err) {
    showShopToast(`Lỗi: ${err.message}`, 'error');
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Xác nhận đặt đơn';
    }
  }
}

document.addEventListener('DOMContentLoaded', () => {
  updateCartBadge();
  loadShopProducts();
});
