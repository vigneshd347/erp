// Supabase Initialization and Sync Layer
var SUPABASE_URL = window.SUPABASE_URL || 'https://stcomjtuuuchdafhssgv.supabase.co';
var SUPABASE_ANON_KEY = window.SUPABASE_ANON_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InN0Y29tanR1dXVjaGRhZmhzc2d2Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzQ3OTg2NDYsImV4cCI6MjA5MDM3NDY0Nn0.scmi8txiJEd334girnUK3EXGLFM6vvqPekRzE2DDaC0';

// Initialize the Supabase client safely
try {
    if (typeof supabase !== 'undefined' && supabase && typeof supabase.createClient === 'function') {
        window._supabaseClient = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
            global: {
                fetch: (url, options = {}) => fetch(url, { ...options, cache: 'no-store' })
            }
        });
        window.supabase = window._supabaseClient;
        console.log("Supabase Client Initialized Successfully!");
    } else {
        console.warn("Supabase CDN library not available. Running in local/offline mode.");
        window._supabaseClient = null;
        window.supabase = null;
    }
} catch (e) {
    console.warn("Supabase initialization error:", e);
    window._supabaseClient = null;
    window.supabase = null;
}

// --- DATA MIGRATION UTILITY ---
// Used once to migrate existing localStorage data to Supabase
window.migrateDataToSupabase = async function () {
    console.log("Starting Data Migration to Supabase...");
    let successCount = 0;

    // 1. Migrate Orders
    const orders = JSON.parse(localStorage.getItem('manti_order_records')) || [];
    if (orders.length > 0) {
        // Map local format to DB format with deduplication
        const seenMigrationOrders = new Set();
        const dbOrders = [];
        orders.forEach(o => {
            const num = (o.id || '').trim();
            if (!num || seenMigrationOrders.has(num)) return;
            seenMigrationOrders.add(num);
            dbOrders.push({
                order_number: num,
                type: o.type,
                date: o.date,
                customer_name: o.customer,
                product_name: o.product,
                total_weight: parseFloat(o.weight),
                weight_unit: o.unit || 'g',
                remark: o.remark || '-'
            });
        });
        const { error } = await window.supabase.from('orders').upsert(dbOrders, { onConflict: 'order_number' });
        if (error) console.error("Error migrating orders:", error);
        else successCount++;
    }

    // 2. Migrate Job Works
    const jobs = JSON.parse(localStorage.getItem('manti_jobwork_records')) || [];
    if (jobs.length > 0) {
        const dbJobs = jobs.map(j => ({
            job_no: j.jobNo,
            date: j.date,
            worker_id: j.workerId,
            worker_name: j.workerName,
            item_name: j.itemName,
            process: j.process,
            issue_wt: parseFloat(j.issueWt) || null,
            receive_wt: parseFloat(j.receiveWt) || null
        }));
        await window.supabase.from('job_works').delete().neq('id', '00000000-0000-0000-0000-000000000000'); // delete all
        const { error } = await window.supabase.from('job_works').insert(dbJobs);
        if (error) console.error("Error migrating job works:", error);
        else successCount++;
    }

    // Set migration flag so sync down knows it's safe to load empty cloud data
    localStorage.setItem('manti_cloud_migrated', 'true');

    alert("Migration complete! " + successCount + " collections migrated to Supabase. Your database is now leading.");
};

// --- OFFLINE-FIRST SYNC LAYER ---
// Pulls down authoritative cloud data and overrides localStorage to update the UI
// --- OPTION B: FULL CLOUD MIGRATION (EPHEMERAL RAM CACHE) ---
// The user requested NO DATA STORED ON DEVICE.
// We intercept all localStorage calls, reroute them to a RAM Map,
// clear the physical disk, and force a cloud fetch on every single page load.

// 1. Wipe all local data to guarantee compliance with "no data stored on device"
// DISABLED TO PREVENT ACCIDENTAL DATA LOSS ON OTHER DEVICES/BROWSERS
// Object.keys(localStorage).forEach(key => {
//     if (key.startsWith('manti_')) {
//         localStorage.removeItem(key);
//     }
// });

// 2. In-Memory Ephemeral Storage
window.ERP_MEMORY = new Map();
window.mantiSyncPromises = [];
const syncLocks = new Map(); // Prevent overlapping syncs for the same key
window._mantiPageUnloading = false;
if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', () => { window._mantiPageUnloading = true; });
    window.addEventListener('beforeunload', () => { window._mantiPageUnloading = true; });
}

function _showSyncNotice(msg, bgColor) {
    if (typeof document === 'undefined' || !document.body) return;
    let el = document.getElementById('manti-cloud-sync-toast');
    if (!el) {
        el = document.createElement('div');
        el.id = 'manti-cloud-sync-toast';
        el.style.cssText = 'position:fixed;bottom:20px;right:20px;z-index:999999;padding:12px 18px;border-radius:10px;color:#fff;font-family:Inter,sans-serif;font-size:0.85rem;font-weight:600;box-shadow:0 8px 24px rgba(0,0,0,0.18);max-width:360px;transition:opacity 0.25s ease;';
        document.body.appendChild(el);
    }
    el.style.background = bgColor || '#b45309';
    el.textContent = msg;
    el.style.opacity = '1';
    clearTimeout(el._timer);
    el._timer = setTimeout(() => { el.style.opacity = '0'; }, 4000);
}

function _isTransientNetworkError(err) {
    const msg = String(err?.message || err || '');
    return /load failed|failed to fetch|networkerror|network request failed|abort|timed out|timeout/i.test(msg);
}

async function _supabaseRetry(fn, maxRetries = 3) {
    let lastRes = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            lastRes = await fn();
            if (!lastRes || !lastRes.error || !_isTransientNetworkError(lastRes.error) || attempt === maxRetries || window._mantiPageUnloading) {
                return lastRes;
            }
        } catch (e) {
            lastRes = { data: null, error: e };
            if (!_isTransientNetworkError(e) || attempt === maxRetries || window._mantiPageUnloading) {
                return lastRes;
            }
        }
        await new Promise(r => setTimeout(r, 400 * Math.pow(2, attempt)));
    }
    return lastRes;
}

// Must be declared FIRST before any code that calls them
const originalGetItem = Storage.prototype.getItem;
const originalSetItem = Storage.prototype.setItem;

// Synchronously bootstrap RAM & Disk immediately on script load so page scripts NEVER see empty state
// NOTE: At this point Storage.prototype.getItem is still the NATIVE function, so localStorage.getItem() is safe to call directly
if (window.MANTI_SEED_DATA) {
    Object.keys(window.MANTI_SEED_DATA).forEach(function(k) {
        try {
            var existing = localStorage.getItem(k);
            if (!existing || existing === '[]' || existing === '{}') {
                existing = JSON.stringify(window.MANTI_SEED_DATA[k]);
                localStorage.setItem(k, existing);
            }
            if (existing) {
                window.ERP_MEMORY.set(k, existing);
            }
        } catch(e) {}
    });
}

function updateSyncIndicator() {
    let indicator = document.getElementById('manti-sync-indicator');
    if (indicator) {
        indicator.remove();
    }
}

// beforeunload sync alert disabled for smooth printing and navigation

Storage.prototype.getItem = function (key) {
    if (key.startsWith('manti_')) {
        if (key === 'manti_active_driver_session') {
            return originalGetItem.call(this, key);
        }
        const memoryVal = window.ERP_MEMORY.get(key);
        const hasSeed = Boolean(window.MANTI_SEED_DATA && window.MANTI_SEED_DATA[key]);
        if (memoryVal !== undefined && memoryVal !== null) {
            if ((memoryVal !== '[]' && memoryVal !== '{}') || !hasSeed) {
                return memoryVal;
            }
        }
        let diskVal = originalGetItem.call(this, key);
        if (!diskVal || diskVal === '[]' || diskVal === '{}') {
            if (hasSeed) {
                diskVal = JSON.stringify(window.MANTI_SEED_DATA[key]);
                window.ERP_MEMORY.set(key, diskVal);
                try { originalSetItem.call(this, key, diskVal); } catch(e){}
            }
        }
        return diskVal || originalGetItem.call(this, key);
    }
    return originalGetItem.call(this, key);
};

window.updateLocalMemoryOnly = function (key, strVal) {
    if (!key) return;
    window.ERP_MEMORY.set(key, strVal);
    try { originalSetItem.call(localStorage, key, strVal); } catch (e) {}
};

Storage.prototype.setItem = function (key, value) {
    if (key === 'manti_cloud_migrated' || key === 'manti_active_driver_session' || key === 'manti_last_report' || key.startsWith('manti_scroll_') || key.startsWith('manti_val_')) {
        return originalSetItem.call(this, key, value);
    }
    if (key.startsWith('manti_')) {
        // Save to RAM and physical disk
        window.ERP_MEMORY.set(key, value);
        try { originalSetItem.call(this, key, value); } catch (e) { }

        // SYNC LOCK: Ensure only one sync happens at a time for this key
        // If a sync is already running, we wait for it to finish then trigger a NEW sync with latest data
        if (syncLocks.has(key)) {
            syncLocks.set(key, 'pending'); // Mark that we need another sync after current one
            return;
        }

        const triggerSync = async () => {
            syncLocks.set(key, 'running');
            try {
                const latestValue = window.ERP_MEMORY.get(key);
                if (!latestValue) return;
                
                const parsedData = JSON.parse(latestValue);
                const promise = window._performSupabaseSync(key, parsedData);
                window.mantiSyncPromises.push(promise);
                updateSyncIndicator();
                
                await promise;
                
                window.mantiSyncPromises = window.mantiSyncPromises.filter(p => p !== promise);
                updateSyncIndicator();
            } catch (e) {
                console.error(`Sync failed for ${key}:`, e);
            } finally {
                const state = syncLocks.get(key);
                syncLocks.delete(key);
                if (state === 'pending') {
                    // Prevent infinite retries if backend throws duplicate error
                    const retries = (window._syncRetryCounts?.get(key) || 0) + 1;
                    if (!window._syncRetryCounts) window._syncRetryCounts = new Map();
                    window._syncRetryCounts.set(key, retries);
                    if (retries <= 2) {
                        setTimeout(triggerSync, 50);
                    } else {
                        window._syncRetryCounts.delete(key);
                    }
                } else if (window._syncRetryCounts) {
                    window._syncRetryCounts.delete(key);
                }
            }
        };

        triggerSync();
        return;
    }
    originalSetItem.call(this, key, value);
};

window.awaitPendingSyncs = async function () {
    if (window.mantiSyncPromises.length > 0 || syncLocks.size > 0) {
        document.body.style.opacity = '0.5';
        document.body.style.pointerEvents = 'none';
        while (window.mantiSyncPromises.length > 0 || syncLocks.size > 0) {
            if (window.mantiSyncPromises.length > 0) {
                const snapshot = [...window.mantiSyncPromises];
                try { await Promise.allSettled(snapshot); } catch (e) { }
            } else {
                await new Promise(r => setTimeout(r, 60));
            }
        }
        document.body.style.opacity = '1';
        document.body.style.pointerEvents = 'auto';
    }
};

window.navigateAfterSync = async function (url) {
    window.location.href = url;
};

// Intercept manual sync calls to enforce single-concurrency RAM locks
window.syncKeyToSupabase = async function(key, data) {
    if (!data) return;
    try {
        localStorage.setItem(key, JSON.stringify(data));
        if (window.mantiSyncPromises.length > 0) {
            await Promise.allSettled([...window.mantiSyncPromises]);
        }
    } catch(e) {
        console.error("Manual sync interception error:", e);
    }
};

// Map Local Data to SQL Schema and Upload
window._performSupabaseSync = async function(key, data) {
    if (!data) return;
    // Safety: ensure window.supabase always points to the client, not the CDN library
    if (window._supabaseClient) {
        window.supabase = window._supabaseClient;
    }
    try {
        if (key === 'manti_order_records') {
            const seenOrders = new Set();
            const dbOrders = [];
            data.forEach(o => {
                const orderNum = (o.id || '').trim();
                if (!orderNum || seenOrders.has(orderNum)) return;
                seenOrders.add(orderNum);
                const extendedData = {
                    items: o.items || [],
                    category: o.category || '',
                    designSubCategory: o.designSubCategory || '',
                    assetType: o.assetType || '',
                    mainMetalType: o.mainMetalType || '',
                    purity: o.purity || '',
                    billNo: o.billNo || '',
                    billImageUrl: o.billImageUrl || '',
                    discountPercent: o.discountPercent || '',
                    discountAmount: o.discountAmount || '',
                    roundOff: o.roundOff || '',
                    mcPercent: o.mcPercent || '',
                    mcAmount: o.mcAmount || '',
                    remark: o.remark || '-',
                    isFixed: o.isFixed || false,
                    sourceId: o.sourceId || ''
                };
                dbOrders.push({
                    order_number: orderNum, type: o.type, date: o.date, due_date: o.dueDate || null,
                    customer_name: o.customer || '', vendor_id: o.vendor || '', product_name: o.product || '',
                    total_weight: parseFloat(o.qty || o.weight) || 0, weight_unit: 'g', remark: JSON.stringify(extendedData),
                    total_amount: parseFloat(o.amount) || 0, paid_amount: parseFloat(o.paidAmount) || 0,
                    status: o.status || 'Draft'
                });
            });
            if (dbOrders.length > 0) {
                // Safely delete stale records using chunked deletes (exclude Customer Orders)
                const { data: cloudIds } = await window.supabase.from('orders').select('order_number').not('type', 'eq', 'Customer Order');
                if (cloudIds) {
                    const localIds = new Set(dbOrders.map(o => o.order_number));
                    const toDelete = cloudIds.filter(c => !localIds.has(c.order_number)).map(c => c.order_number);
                    if (toDelete.length > 0) {
                        for (let i = 0; i < toDelete.length; i += 100) {
                            const chunk = toDelete.slice(i, i + 100);
                            await window.supabase.from('orders').delete().in('order_number', chunk);
                        }
                    }
                }
                const { error } = await window.supabase.from('orders').upsert(dbOrders, { onConflict: 'order_number' });
                if (error) { console.error("Orders Sync Error:", error); alert("Failed to save Orders to Cloud: " + error.message); }
            } else {
                await window.supabase.from('orders').delete().not('type', 'eq', 'Customer Order');
            }
        } else if (key === 'manti_customer_orders') {
            if (!window.supabase) return;
            const seenCustOrders = new Set();
            const dbOrders = [];
            data.forEach(o => {
                const orderNum = (o.id || '').trim();
                if (!orderNum || seenCustOrders.has(orderNum)) return;
                seenCustOrders.add(orderNum);
                const remarkData = {
                    customerDetails: o.customerDetails || {},
                    product: o.product || '',
                    quantity: parseInt(o.quantity, 10) || 1,
                    size: o.size || '',
                    weightMin: o.weightMin || 0,
                    weightMax: o.weightMax || 0,
                    metalType: o.metalType || '',
                    metalPurity: o.metalPurity || '',
                    deliveryDate: o.deliveryDate || '',
                    mcPercent: o.mcPercent || '',
                    mcAmount: o.mcAmount || '',
                    estimatedValue: o.estimatedValue || 0,
                    images: o.images || [],
                    pdfUrl: o.pdfUrl || '',
                    completedDate: o.completedDate || '',
                    cancelledDate: o.cancelledDate || '',
                    remark: o.remark || '-'
                };
                dbOrders.push({
                    order_number: orderNum,
                    type: 'Customer Order',
                    date: o.date || new Date().toISOString().split('T')[0],
                    due_date: o.deliveryDate || null,
                    customer_name: o.customerDetails?.name || '',
                    vendor_id: '',
                    product_name: o.product || '',
                    total_weight: parseFloat(o.weightMax) || 0,
                    weight_unit: 'g',
                    remark: JSON.stringify(remarkData),
                    total_amount: parseFloat(o.estimatedValue) || 0,
                    paid_amount: 0,
                    status: o.status || 'Open'
                });
            });
            if (dbOrders.length > 0) {
                // Safely delete stale customer orders from the cloud database
                const { data: cloudIds } = await _supabaseRetry(() =>
                    window.supabase.from('orders').select('order_number').eq('type', 'Customer Order')
                );
                if (cloudIds) {
                    const localIds = new Set(dbOrders.map(o => o.order_number));
                    const toDelete = cloudIds.filter(c => !localIds.has(c.order_number)).map(c => c.order_number);
                    if (toDelete.length > 0) {
                        for (let i = 0; i < toDelete.length; i += 100) {
                            const chunk = toDelete.slice(i, i + 100);
                            await _supabaseRetry(() => window.supabase.from('orders').delete().in('order_number', chunk));
                        }
                    }
                }
                let upsertError = null;
                for (let i = 0; i < dbOrders.length; i += 50) {
                    const chunk = dbOrders.slice(i, i + 50);
                    const { error } = await _supabaseRetry(() =>
                        window.supabase.from('orders').upsert(chunk, { onConflict: 'order_number' })
                    );
                    if (error) {
                        upsertError = error;
                        break;
                    }
                }
                if (upsertError) {
                    console.error("Customer Orders Sync Error:", upsertError);
                    if (!window._mantiPageUnloading && navigator.onLine !== false) {
                        if (_isTransientNetworkError(upsertError)) {
                            _showSyncNotice("Saved locally — Cloud sync unreachable (" + (upsertError.message || "Network error") + ")", "#b45309");
                        } else {
                            alert("Failed to save Customer Orders to Cloud: " + (upsertError.message || upsertError));
                        }
                    }
                }
            } else {
                await _supabaseRetry(() => window.supabase.from('orders').delete().eq('type', 'Customer Order'));
            }
        } else if (key === 'manti_jobwork_records') {
            const dbJobs = data.map(j => ({
                job_no: j.jobNo || j.jobnum,
                date: j.date,
                worker_id: j.workerId || '',
                worker_name: j.workerName || j.worker || '',
                item_name: j.itemName || j.item || j.product || '',
                process: j.process,
                status: j.status || '',
                issue_wt: parseFloat(j.issueWt) || null,
                receive_wt: parseFloat(j.receiveWt) || null,
                data: {
                    issueLines: j.issueLines || [],
                    receiveLines: j.receiveLines || [],
                    issueType: j.issueType || '',
                    returnType: j.returnType || ''
                }
            }));
            if (dbJobs.length > 0) {
                const { error: delErr } = await window.supabase.from('job_works').delete().neq('worker_id', 'NON_EXISTENT_MAGIC_STRING');
                if (delErr) { console.error("Job Works Sync Error:", delErr); alert("Failed to clear Job Works for sync: " + delErr.message); }
                const { error } = await window.supabase.from('job_works').insert(dbJobs);
                if (error) { console.error("Job Works Sync Error:", error); alert("Failed to save Job Works to Cloud: " + error.message); }
            }
        } else if (key === 'manti_saved_invoices') {
            const dbInvoices = [];
            if (data && typeof data === 'object') {
                Object.entries(data).forEach(([soId, val]) => {
                    const entries = Array.isArray(val) ? val : [val];
                    const entry = entries[entries.length - 1];
                    if (!entry) return;
                    let valObj = entry;
                    if (typeof entry === 'string') {
                        try {
                            valObj = JSON.parse(decodeURIComponent(escape(atob(entry.trim().replace(/ /g, '+')))));
                        } catch(e) {}
                    }
                    if (!valObj || typeof valObj !== 'object') return;

                    const invNum = valObj.inv_no || valObj.invoiceData?.invoiceNum || valObj.invoiceNum || soId || '';
                    const invDate = valObj.inv_date || valObj.date || valObj.invoiceData?.date || new Date().toISOString().split('T')[0];
                    const sub = parseFloat(String(valObj.subTotal || valObj.totals?.subtotal || "0").replace(/[^0-9.-]+/g, "")) || 0;
                    const tax = (parseFloat(String(valObj.cgstTotal || valObj.totals?.cgstTotal || "0").replace(/[^0-9.-]+/g, "")) || 0) + (parseFloat(String(valObj.sgstTotal || valObj.totals?.sgstTotal || "0").replace(/[^0-9.-]+/g, "")) || 0);
                    const gt  = parseFloat(String(valObj.grandTotal || valObj.totals?.grandTotal || "0").replace(/[^0-9.-]+/g, "")) || 0;
                    const status = valObj.payment_status || valObj.paymentStatus || valObj.status || 'Unpaid';

                    dbInvoices.push({
                        invoice_number: String(invNum),
                        date: String(invDate),
                        customer_data: valObj.customerData || {
                            bill_name: valObj.bill_name || '', bill_address: valObj.bill_address || '', bill_state: valObj.bill_state || '', bill_gstin: valObj.bill_gstin || '', bill_mobile: valObj.bill_mobile || '', bill_email: valObj.bill_email || '',
                            ship_name: valObj.ship_name || '', ship_address: valObj.ship_address || '', ship_state: valObj.ship_state || '', ship_gstin: valObj.ship_gstin || '', ship_mobile: valObj.ship_mobile || '', ship_email: valObj.ship_email || ''
                        },
                        items: valObj.items || [],
                        subtotal: sub,
                        tax_rate: tax,
                        total_amount: gt,
                        payment_status: status
                    });
                });
            }

            if (dbInvoices.length > 0) {
                const validInvoices = dbInvoices.filter(i => i.invoice_number && i.invoice_number.trim() !== '');
                if (validInvoices.length > 0) {
                    const { error } = await window.supabase.from('invoices').upsert(validInvoices, { onConflict: 'invoice_number' });
                    if (error) { console.error("Invoices Sync Error:", error); }
                }
            }
        } else if (key === 'manti_saved_quotations') {
            const dbQuotations = [];
            if (data && typeof data === 'object') {
                Object.entries(data).forEach(([soId, val]) => {
                    const entries = Array.isArray(val) ? val : [val];
                    const entry = entries[entries.length - 1];
                    if (!entry) return;
                    let valObj = entry;
                    if (typeof entry === 'string') {
                        try {
                            valObj = JSON.parse(decodeURIComponent(escape(atob(entry.trim().replace(/ /g, '+')))));
                        } catch(e) {}
                    }
                    if (!valObj || typeof valObj !== 'object') return;

                    const quotNum = valObj.inv_no || valObj.quotationData?.quotNum || valObj.invoiceNum || soId || '';
                    const quotDate = valObj.inv_date || valObj.date || valObj.quotationData?.date || new Date().toISOString().split('T')[0];
                    const sub = parseFloat(String(valObj.subTotal || valObj.totals?.subtotal || "0").replace(/[^0-9.-]+/g, "")) || 0;
                    const tax = (parseFloat(String(valObj.cgstTotal || valObj.totals?.cgstTotal || "0").replace(/[^0-9.-]+/g, "")) || 0) + (parseFloat(String(valObj.sgstTotal || valObj.totals?.sgstTotal || "0").replace(/[^0-9.-]+/g, "")) || 0);
                    const gt  = parseFloat(String(valObj.grandTotal || valObj.totals?.grandTotal || "0").replace(/[^0-9.-]+/g, "")) || 0;

                    dbQuotations.push({
                        invoice_number: String(quotNum),
                        date: String(quotDate),
                        customer_data: valObj.customerData || {
                            bill_name: valObj.bill_name || '', bill_address: valObj.bill_address || '', bill_state: valObj.bill_state || '', bill_gstin: valObj.bill_gstin || '', bill_mobile: valObj.bill_mobile || '', bill_email: valObj.bill_email || '',
                            ship_name: valObj.ship_name || '', ship_address: valObj.ship_address || '', ship_state: valObj.ship_state || '', ship_gstin: valObj.ship_gstin || '', ship_mobile: valObj.ship_mobile || '', ship_email: valObj.ship_email || ''
                        },
                        items: valObj.items || [],
                        subtotal: sub,
                        tax_rate: tax,
                        total_amount: gt,
                        payment_status: 'Quotation'
                    });
                });
            }

            if (dbQuotations.length > 0) {
                const validQuotations = dbQuotations.filter(q => q.invoice_number && q.invoice_number.trim() !== '');
                if (validQuotations.length > 0) {
                    const { error } = await window.supabase.from('invoices').upsert(validQuotations, { onConflict: 'invoice_number' });
                    if (error) { console.error("Quotations Sync Error:", error); }
                }
            }
        } else if (key === 'manti_vendor_kyc_records') {
            if (!window.supabase) return;
            const seenVendorIds = new Set();
            const dbVendors = [];
            data.forEach(v => {
                if (!v || typeof v !== 'object') return;
                const vid = String(v.id || '').trim();
                if (!vid || seenVendorIds.has(vid)) return;
                seenVendorIds.add(vid);
                dbVendors.push({
                    id: vid,
                    date: v.date || null,
                    name: v.name || '',
                    mobile: v.mobile || '',
                    email: v.email || null,
                    company_type: v.type || null,
                    address: v.address || null,
                    city: v.city || null,
                    state: v.state || null,
                    pin: v.pin || null,
                    gst: v.gst || null,
                    pan: v.pan || null,
                    msme: v.msme || null,
                    bank_name: v.bankName || null,
                    bank_branch: v.bankBranch || null,
                    bank_acc: v.bankAcc || null,
                    bank_ifsc: v.bankIfsc || null,
                    bank_upi: v.bankUpi || null
                });
            });
            if (dbVendors.length > 0) {
                // Safely delete stale records using chunked deletes
                const { data: cloudIds } = await _supabaseRetry(() =>
                    window.supabase.from('vendor_kyc').select('id')
                );
                if (cloudIds) {
                    const localIds = new Set(dbVendors.map(v => v.id));
                    const toDelete = cloudIds.filter(c => !localIds.has(c.id)).map(c => c.id);
                    if (toDelete.length > 0) {
                        for (let i = 0; i < toDelete.length; i += 100) {
                            const chunk = toDelete.slice(i, i + 100);
                            await _supabaseRetry(() => window.supabase.from('vendor_kyc').delete().in('id', chunk));
                        }
                    }
                }
                let upsertError = null;
                for (let i = 0; i < dbVendors.length; i += 50) {
                    const chunk = dbVendors.slice(i, i + 50);
                    const { error } = await _supabaseRetry(() =>
                        window.supabase.from('vendor_kyc').upsert(chunk, { onConflict: 'id' })
                    );
                    if (error) {
                        upsertError = error;
                        break;
                    }
                }
                if (upsertError) {
                    console.error("Vendor KYC Sync Error:", upsertError);
                    if (!window._mantiPageUnloading && navigator.onLine !== false) {
                        if (_isTransientNetworkError(upsertError)) {
                            _showSyncNotice("Vendor KYC saved locally — Cloud sync unreachable (" + (upsertError.message || "Network error") + ")", "#b45309");
                        } else {
                            alert("Failed to save Vendor KYC to Cloud: " + (upsertError.message || upsertError));
                        }
                    }
                }
            } else {
                await _supabaseRetry(() => window.supabase.from('vendor_kyc').delete().neq('id', 'NON_EXISTENT'));
            }
        } else if (key === 'manti_supplier_kyc_records') {
            const dbSuppliers = data.map(v => ({
                id: v.id, date: v.date || null, name: v.name || '', mobile: v.mobile || '', email: v.email || null,
                company_type: v.type || null, address: v.address || null, city: v.city || null, state: v.state || null,
                pin: v.pin || null, gst: v.gst || null, pan: v.pan || null, msme: v.msme || null, bank_name: v.bankName || null,
                bank_branch: v.bankBranch || null, bank_acc: v.bankAcc || null, bank_ifsc: v.bankIfsc || null, bank_upi: v.bankUpi || null
            }));
            if (dbSuppliers.length > 0) {
                // Safely delete stale records using chunked deletes
                const { data: cloudIds } = await window.supabase.from('supplier_kyc').select('id');
                if (cloudIds) {
                    const localIds = new Set(dbSuppliers.map(s => s.id));
                    const toDelete = cloudIds.filter(c => !localIds.has(c.id)).map(c => c.id);
                    if (toDelete.length > 0) {
                        for (let i = 0; i < toDelete.length; i += 100) {
                            const chunk = toDelete.slice(i, i + 100);
                            await window.supabase.from('supplier_kyc').delete().in('id', chunk);
                        }
                    }
                }
                const { error } = await window.supabase.from('supplier_kyc').upsert(dbSuppliers, { onConflict: 'id' });
                if (error) {
                    console.error("Supplier KYC Sync Error:", error);
                    alert("Failed to save Supplier KYC to Cloud: " + error.message + " (Check if the table exists in Supabase)");
                }
            } else {
                await window.supabase.from('supplier_kyc').delete().neq('id', 'NON_EXISTENT');
            }
        } else if (key === 'manti_staff_records') {
            const dbStaff = data.map(s => ({
                id: s.id, name: s.name || '', type: s.type || '', mobile: s.mobile || null,
                email: s.email || null, data: s
            }));
            if (dbStaff.length > 0) {
                // Safely delete stale records using chunked deletes
                const { data: cloudIds } = await window.supabase.from('staff_records').select('id');
                if (cloudIds) {
                    const localIds = new Set(dbStaff.map(s => s.id));
                    const toDelete = cloudIds.filter(c => !localIds.has(c.id)).map(c => c.id);
                    if (toDelete.length > 0) {
                        for (let i = 0; i < toDelete.length; i += 100) {
                            const chunk = toDelete.slice(i, i + 100);
                            await window.supabase.from('staff_records').delete().in('id', chunk);
                        }
                    }
                }
                const { error } = await window.supabase.from('staff_records').upsert(dbStaff, { onConflict: 'id' });
                if (error) { console.error("Staff Records Sync Error:", error); alert("Failed to save Staff Records to Cloud: " + error.message); }
            } else {
                await window.supabase.from('staff_records').delete().neq('id', 'NON_EXISTENT');
            }
        } else if (key === 'manti_assets') {
            const dbAssets = data.map(a => ({
                id: a.id, name: a.name || '', category: a.category || '', purchase_date: a.purchaseDate || null,
                value: parseFloat(a.value) || 0, status: a.status || '', data: a
            }));
            if (dbAssets.length > 0) {
                // Safely delete stale records using chunked deletes
                const { data: cloudIds } = await window.supabase.from('assets').select('id');
                if (cloudIds) {
                    const localIds = new Set(dbAssets.map(a => a.id));
                    const toDelete = cloudIds.filter(c => !localIds.has(c.id)).map(c => c.id);
                    if (toDelete.length > 0) {
                        for (let i = 0; i < toDelete.length; i += 100) {
                            const chunk = toDelete.slice(i, i + 100);
                            await window.supabase.from('assets').delete().in('id', chunk);
                        }
                    }
                }
                const { error } = await window.supabase.from('assets').upsert(dbAssets, { onConflict: 'id' });
                if (error) { console.error("Assets Sync Error:", error); alert("Failed to save Assets to Cloud: " + error.message); }
            } else {
                await window.supabase.from('assets').delete().neq('id', 'NON_EXISTENT');
            }
        } else if (key === 'manti_delivery_challan_records') {
            const dbChallans = data.map(c => ({
                id: c.id, date: c.date, customer_name: c.customer || '', status: c.status || 'Draft',
                total_amount: parseFloat(c.total) || 0, items: c.items || []
            }));
            if (dbChallans.length > 0) {
                // Safely delete stale records using chunked deletes
                const { data: cloudIds } = await window.supabase.from('delivery_challans').select('id');
                if (cloudIds) {
                    const localIds = new Set(dbChallans.map(c => c.id));
                    const toDelete = cloudIds.filter(c => !localIds.has(c.id)).map(c => c.id);
                    if (toDelete.length > 0) {
                        for (let i = 0; i < toDelete.length; i += 100) {
                            const chunk = toDelete.slice(i, i + 100);
                            await window.supabase.from('delivery_challans').delete().in('id', chunk);
                        }
                    }
                }
                const { error } = await window.supabase.from('delivery_challans').upsert(dbChallans, { onConflict: 'id' });
                if (error) { console.error("Delivery Challans Sync Error:", error); alert("Failed to save Delivery Challans to Cloud: " + error.message); }
            } else {
                await window.supabase.from('delivery_challans').delete().neq('id', 'NON_EXISTENT');
            }
        } else if (key === 'manti_payments_made') {
            // Deduplicate by id before upserting
            const seenPmtIds = new Map();
            data.forEach(p => {
                if (!p.id) return;
                seenPmtIds.set(p.id, {
                    id: p.id,
                    vendor: p.vendor || '',
                    date: p.date,
                    amount: parseFloat(p.amount) || 0,
                    mode: p.mode || '',
                    account: p.account || '',
                    notes: p.notes || '',
                    reference: p.reference || '',
                    applications: p.applications || []
                });
            });
            const dbPayments = Array.from(seenPmtIds.values());
            if (dbPayments.length > 0) {
                // Safely delete stale records using chunked deletes
                const { data: cloudIds } = await window.supabase.from('payments_made').select('id');
                if (cloudIds) {
                    const localIds = new Set(dbPayments.map(p => p.id));
                    const toDelete = cloudIds.filter(c => !localIds.has(c.id)).map(c => c.id);
                    if (toDelete.length > 0) {
                        for (let i = 0; i < toDelete.length; i += 100) {
                            const chunk = toDelete.slice(i, i + 100);
                            await window.supabase.from('payments_made').delete().in('id', chunk);
                        }
                    }
                }
                const { error } = await window.supabase.from('payments_made').upsert(dbPayments, { onConflict: 'id' });
                if (error) { console.error("Payments Sync Error:", error); alert("Failed to save Payments to Cloud: " + error.message); }
            } else {
                await window.supabase.from('payments_made').delete().neq('id', 'NON_EXISTENT');
            }
        } else if (key === 'manti_expenses') {
            const dbExpenses = data.map(e => {
                const extended = {
                    items: e.items || [],
                    paidAmount: parseFloat(e.paidAmount) || 0,
                    discount: parseFloat(e.discount) || 0,
                    roundOff: parseFloat(e.roundOff) || 0,
                    total: parseFloat(e.total) || 0,
                    status: e.status || 'Payment Pending',
                    discountPercent: e.discountPercent || '',
                    discountAmount: e.discountAmount || ''
                };
                return {
                    id: e.id, date: e.date, expense_account: e.account || '', amount: parseFloat(e.amount) || 0,
                    paid_through: e.paidThrough || '', vendor: e.vendor || null,
                    gst_percent: e.gstPercent || null, gst_amount: e.gstAmount || null,
                    reference: e.reference || '', notes: e.notes || '', bill_url: e.billUrl || null,
                    items: extended
                };
            });
            if (dbExpenses.length > 0) {
                // Safely delete stale records using chunked deletes
                const { data: cloudIds } = await window.supabase.from('expenses').select('id');
                if (cloudIds) {
                    const localIds = new Set(dbExpenses.map(e => e.id));
                    const toDelete = cloudIds.filter(c => !localIds.has(c.id)).map(c => c.id);
                    if (toDelete.length > 0) {
                        for (let i = 0; i < toDelete.length; i += 100) {
                            const chunk = toDelete.slice(i, i + 100);
                            await window.supabase.from('expenses').delete().in('id', chunk);
                        }
                    }
                }
                const { error } = await window.supabase.from('expenses').upsert(dbExpenses, { onConflict: 'id' });
                if (error) { console.error("Expenses Sync Error:", error); alert("Failed to save Expenses to Cloud: " + error.message); }
            } else {
                await window.supabase.from('expenses').delete().neq('id', 'NON_EXISTENT');
            }
        } else if (key === 'manti_journal_entries') {
            // Map and deduplicate by id before upserting.
            // Postgres throws "ON CONFLICT DO UPDATE command cannot affect row a second time"
            // if the same id appears more than once in a single upsert batch.
            const seenIds = new Map();
            data.forEach(j => {
                const id = j.id || j.no;
                if (!id) return;
                // Keep the last (most recently added) entry for each id
                seenIds.set(id, {
                    id,
                    date: j.date,
                    amount: parseFloat(j.amount) || 0,
                    description: j.description || j.notes || '',
                    lines: j.lines || []
                });
            });
            const dbJournals = Array.from(seenIds.values());
            if (dbJournals.length > 0) {
                // Safely delete stale records using chunked deletes
                const { data: cloudIds } = await window.supabase.from('journal_entries').select('id');
                if (cloudIds) {
                    const localIds = new Set(dbJournals.map(j => j.id));
                    const toDelete = cloudIds.filter(c => !localIds.has(c.id)).map(c => c.id);
                    if (toDelete.length > 0) {
                        for (let i = 0; i < toDelete.length; i += 100) {
                            const chunk = toDelete.slice(i, i + 100);
                            await window.supabase.from('journal_entries').delete().in('id', chunk);
                        }
                    }
                }
                const { error } = await window.supabase.from('journal_entries').upsert(dbJournals, { onConflict: 'id' });
                if (error) { console.error("Journal Entries Sync Error:", error); alert("Failed to save Journal Entries to Cloud: " + error.message); }
            } else {
                await window.supabase.from('journal_entries').delete().neq('id', 'NON_EXISTENT');
            }
        } else if (key === 'manti_bank_accounts') {
            const dbAccounts = data.map(a => ({
                id: a.id, account_name: a.name, type: a.type || 'Bank', bank_name: a.bankName || '', "number": a.number || '',
                loan_number: a.loanNumber || '', emi_amount: parseFloat(a.emiAmount) || 0,
                opening_balance: parseFloat(a.openingBalance) || 0, opening_date: a.openingDate || null
            }));
            
            if (dbAccounts.length > 0) {
                // Safely delete stale records using chunked deletes
                const { data: cloudIds } = await window.supabase.from('bank_accounts').select('id');
                if (cloudIds) {
                    const localIds = new Set(dbAccounts.map(a => a.id));
                    const toDelete = cloudIds.filter(c => !localIds.has(c.id)).map(c => c.id);
                    if (toDelete.length > 0) {
                        for (let i = 0; i < toDelete.length; i += 100) {
                            const chunk = toDelete.slice(i, i + 100);
                            await window.supabase.from('bank_accounts').delete().in('id', chunk);
                        }
                    }
                }
                const { error } = await window.supabase.from('bank_accounts').upsert(dbAccounts, { onConflict: 'id' });
                if (error) { console.error("Bank Accounts Sync Error:", error); alert("Failed to save Bank Accounts to Cloud: " + error.message); }
            } else {
                await window.supabase.from('bank_accounts').delete().neq('id', 'NON_EXISTENT');
            }
        } else if (key === 'manti_stock_history') {
            // Deduplicate by ID
            const seenStockIds = new Map();
            data.forEach(s => {
                let id = (s.id || '').toString().trim();
                if (!id || id === 'undefined') {
                    id = `ADJ-OLD-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
                }
                // Normalize ADJ IDs to 4-digit padding
                if (id.startsWith('ADJ-')) {
                    const num = parseInt(id.replace('ADJ-', ''));
                    if (!isNaN(num)) id = `ADJ-${num.toString().padStart(4, '0')}`;
                }

                // Parse date to ISO
                let isoDate = new Date().toISOString();
                if (s.date) {
                    let pd = new Date(s.date);
                    if (isNaN(pd.getTime())) {
                        // Try DD/MM/YYYY HH:MM format
                        const parts = s.date.split(' ');
                        const dateParts = (parts[0] || '').split('/');
                        if (dateParts.length === 3) {
                            const timePart = parts[1] || '00:00';
                            pd = new Date(`${dateParts[2]}-${dateParts[1]}-${dateParts[0]}T${timePart}:00`);
                        }
                    }
                    if (!isNaN(pd.getTime())) isoDate = pd.toISOString();
                }

                const note = s.note || s.details || '';
                const status = s.status || '';
                const extDetails = JSON.stringify({ id, note, status });

                seenStockIds.set(id, {
                    id,
                    date: isoDate,
                    type: s.type || '',
                    details: extDetails,
                    qty: parseFloat(s.qty) || 0,
                    weight: parseFloat(s.weight) || 0,
                    metal_type: s.metal || s.metal_type || ''
                });
                });


            const stockArray = Array.from(seenStockIds.values());

            if (stockArray.length > 0) {
                // Upsert all current records by TEXT id
                const { error: upErr } = await window.supabase
                    .from('stock_history')
                    .upsert(stockArray, { onConflict: 'id' });
                    
                if (upErr) {
                    console.error('Stock history upsert error:', upErr);
                    alert('Failed to save Stock Adjustment to Cloud: ' + upErr.message);
                } else {
                    console.log(`Stock history synced: ${stockArray.length} records`);
                    // Safely delete stale records using chunked deletes
                    const { data: cloudIds } = await window.supabase.from('stock_history').select('id');
                    if (cloudIds) {
                        const localIds = new Set(stockArray.map(s => s.id));
                        const toDelete = cloudIds.filter(c => !localIds.has(c.id)).map(c => c.id);
                        if (toDelete.length > 0) {
                            for (let i = 0; i < toDelete.length; i += 100) {
                                const chunk = toDelete.slice(i, i + 100);
                                await window.supabase.from('stock_history').delete().in('id', chunk);
                            }
                        }
                    }
                }
            } else {
                // No records — wipe the table
                await window.supabase.from('stock_history').delete().neq('id', 'NOTHING');
            }

            // Update RAM with normalized data
            const ramStock = data.map(s => {
                let id = (s.id || '').toString().trim();
                if (!id || id === 'undefined') {
                    // Try to find the generated ID if missing
                    const generatedMatch = stockArray.find(st => st.date.includes(s.date) && st.qty == parseFloat(s.qty || 0));
                    if (generatedMatch) id = generatedMatch.id;
                    else id = `ADJ-OLD-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
                }
                if (id.startsWith('ADJ-')) {
                    const num = parseInt(id.replace('ADJ-', ''));
                    if (!isNaN(num)) id = `ADJ-${num.toString().padStart(4, '0')}`;
                }
                return { ...s, id, status: s.status || '' };
            });
            // Safely merge normalized IDs into the latest local data instead of blindly overwriting
            const currentRAM = window.ERP_MEMORY.get('manti_stock_history');
            if (currentRAM) {
                try {
                    const currentData = JSON.parse(currentRAM);
                    let merged = false;
                    currentData.forEach(s => {
                        const match = ramStock.find(r => r.date === s.date && Math.abs((parseFloat(r.weight) || 0) - (parseFloat(s.weight) || 0)) < 0.001 && r.type === s.type);
                        if (match && s.id !== match.id) {
                            s.id = match.id;
                            merged = true;
                        }
                    });
                    if (merged) {
                        window.ERP_MEMORY.set('manti_stock_history', JSON.stringify(currentData));
                        originalSetItem.call(localStorage, 'manti_stock_history', JSON.stringify(currentData));
                    }
                } catch (e) {
                    console.error("Error merging stock IDs:", e);
                }
            } else {
                window.ERP_MEMORY.set('manti_stock_history', JSON.stringify(ramStock));
                try { originalSetItem.call(localStorage, 'manti_stock_history', JSON.stringify(ramStock)); } catch(e) {}
            }
        } else if (key === 'manti_designs') {
            const dbDesigns = data.map(d => ({
                id: d.id, category: d.category, sub_category: d.subCategory || null,
                weight: parseFloat(d.weight) || 0, size: d.size || null,
                image_url: d.imageUrl || null
            }));
            if (dbDesigns.length > 0) {
                // Safely delete stale records using chunked deletes
                const { data: cloudIds } = await window.supabase.from('designs').select('id').range(0, 9999);
                if (cloudIds) {
                    const localIds = new Set(dbDesigns.map(d => d.id));
                    const toDelete = cloudIds.filter(c => !localIds.has(c.id)).map(c => c.id);
                    if (toDelete.length > 0) {
                        for (let i = 0; i < toDelete.length; i += 100) {
                            const chunk = toDelete.slice(i, i + 100);
                            await window.supabase.from('designs').delete().in('id', chunk);
                        }
                    }
                }
                const { error } = await window.supabase.from('designs').upsert(dbDesigns, { onConflict: 'id' });
                if (error) { console.error("Designs Sync Error:", error); }
                try {
                    await window.supabase.from('app_settings').upsert({ setting_key: 'manti_designs', setting_value: data }, { onConflict: 'setting_key' });
                } catch(e) {}
            } else {
                await window.supabase.from('designs').delete().neq('id', 'NON_EXISTENT');
                try {
                    await window.supabase.from('app_settings').upsert({ setting_key: 'manti_designs', setting_value: [] }, { onConflict: 'setting_key' });
                } catch(e) {}
            }
        } else if (key === 'manti_trees') {
            const dbTrees = data.map(t => ({
                id: t.id, tree_no: t.treeNo, date: t.date,
                total_weight: parseFloat(t.totalWeight) || 0,
                designs: t.designs || [],
                notes: t.notes || null
            }));
            if (dbTrees.length > 0) {
                const idList = dbTrees.map(t => `'${t.id}'`).join(',');
                await window.supabase.from('trees').delete().not('id', 'in', `(${idList})`);
                const { error } = await window.supabase.from('trees').upsert(dbTrees, { onConflict: 'id' });
                if (error) { console.error("Trees Sync Error:", error); alert("Failed to save Trees to Cloud."); }
            } else {
                await window.supabase.from('trees').delete().neq('id', '00000000-0000-0000-0000-000000000000');
            }
        } else {
            const { error } = await window.supabase.from('settings').upsert({
                setting_key: key, setting_value: data, updated_at: new Date().toISOString()
            }, { onConflict: 'setting_key' });
            if (error) { console.warn(`[Supabase Sync] Background save notice for ${key}:`, error.message || error); }
        }
    } catch (e) {
        console.warn(`[Supabase Sync] Background network sync notice for ${key}:`, e.message || e);
    }
}

// Global Cloud Fetcher
window.fetchEverythingFromCloud = async function () {
    console.log("%c[ERP DEBUG] fetchEverythingFromCloud STARTED", "color: #38bdf8; font-weight: bold;");

    function ensureSeedData(k) {
        let val = originalGetItem.call(localStorage, k);
        if (!val || val === '[]' || val === '{}') {
            if (window.MANTI_SEED_DATA && window.MANTI_SEED_DATA[k]) {
                val = JSON.stringify(window.MANTI_SEED_DATA[k]);
                try { originalSetItem.call(localStorage, k, val); } catch(e) {}
            }
        }
        if (val) {
            window.ERP_MEMORY.set(k, val);
        }
        return val;
    }

    const localKeys = [
        'manti_order_records', 'manti_customer_orders', 'manti_jobwork_records',
        'manti_saved_invoices', 'manti_saved_quotations', 'manti_vendor_kyc_records',
        'manti_supplier_kyc_records', 'manti_staff_records', 'manti_assets',
        'manti_delivery_challan_records', 'manti_payments_made', 'manti_expenses',
        'manti_journal_entries', 'manti_bank_accounts', 'manti_stock_history',
        'manti_designs', 'manti_trees'
    ];

    if (!window.supabase || !window.supabase.from) {
        console.warn("[ERP DEBUG] Supabase client is not available. Loading local/seed data immediately...");
        localKeys.forEach(k => ensureSeedData(k));
        window.isCloudDataLoaded = true;
        document.dispatchEvent(new Event('CloudDataLoaded'));
        return;
    }

    if (window._supabaseClient) {
        window.supabase = window._supabaseClient;
    }

    try {
        const fetchAllPromise = Promise.all([
            window.supabase.from('orders').select('*').range(0, 9999),
            window.supabase.from('job_works').select('*').range(0, 9999),
            window.supabase.from('invoices').select('*').range(0, 9999),
            window.supabase.from('vendor_kyc').select('*').range(0, 9999),
            window.supabase.from('supplier_kyc').select('*').range(0, 9999),
            window.supabase.from('staff_records').select('*').range(0, 9999),
            window.supabase.from('assets').select('*').range(0, 9999),
            window.supabase.from('delivery_challans').select('*').range(0, 9999),
            window.supabase.from('payments_made').select('*').range(0, 9999),
            window.supabase.from('expenses').select('*').range(0, 9999),
            window.supabase.from('journal_entries').select('*').range(0, 9999),
            window.supabase.from('bank_accounts').select('*').range(0, 9999),
            window.supabase.from('stock_history').select('id,date,type,details,qty,weight,metal_type').range(0, 9999),

            window.supabase.from('settings').select('*').range(0, 9999),
            window.supabase.from('designs').select('*').range(0, 9999),
            window.supabase.from('trees').select('*').range(0, 9999)
        ]);

        const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error("Supabase cloud fetch timeout (4s)")), 4000));

        const [
            ordersRes, jobsRes, invoicesRes, vendorRes,
            supplierRes, staffRes, assetsRes, challansRes,
            paymentsRes, expensesRes, journalsRes, accountsRes,
            stockRes, settingsRes, designsRes, treesRes
        ] = await Promise.race([fetchAllPromise, timeoutPromise]);

        console.log("%c[ERP DEBUG] All 16 queries completed.", "color: #4ade80;",
            "\n  orders:", ordersRes.data?.length ?? 'ERR:' + JSON.stringify(ordersRes.error),
            "\n  vendor_kyc:", vendorRes.data?.length ?? 'ERR:' + JSON.stringify(vendorRes.error),
            "\n  expenses:", expensesRes.data?.length ?? 'ERR:' + JSON.stringify(expensesRes.error),
            "\n  payments:", paymentsRes.data?.length ?? 'ERR:' + JSON.stringify(paymentsRes.error),
            "\n  settings:", settingsRes.data?.length ?? 'ERR:' + JSON.stringify(settingsRes.error),
            "\n  designs:", designsRes.data?.length ?? 'ERR:' + JSON.stringify(designsRes.error),
            "\n  journals:", journalsRes.data?.length ?? 'ERR:' + JSON.stringify(journalsRes.error),
            "\n  stock:", stockRes.data?.length ?? 'ERR:' + JSON.stringify(stockRes.error)
        );

        // 1. Orders
        if (ordersRes.data && ordersRes.data.length > 0) {
            const standardOrders = [];
            const customerOrders = [];
            
            ordersRes.data.forEach(o => {
                let extended = {};
                let remark = o.remark;
                if (o.remark && o.remark.startsWith('{')) {
                    try {
                        extended = JSON.parse(o.remark);
                        remark = extended.remark || '-';
                    } catch(e) {}
                }
                
                if (o.type === 'Customer Order') {
                    customerOrders.push({
                        id: o.order_number,
                        type: o.type,
                        date: o.date,
                        deliveryDate: extended.deliveryDate || o.due_date || '',
                        customerDetails: extended.customerDetails || { name: o.customer_name },
                        product: o.product_name,
                        quantity: parseInt(extended.quantity, 10) || 1,
                        size: extended.size || '',
                        weightMin: extended.weightMin || 0,
                        weightMax: extended.weightMax || 0,
                        metalType: extended.metalType || '',
                        metalPurity: extended.metalPurity || '',
                        mcPercent: extended.mcPercent || '',
                        mcAmount: extended.mcAmount || '',
                        estimatedValue: extended.estimatedValue || o.total_amount,
                        images: extended.images || [],
                        pdfUrl: extended.pdfUrl || '',
                        completedDate: extended.completedDate || '',
                        cancelledDate: extended.cancelledDate || '',
                        status: o.status,
                        timestamp: o.created_at
                    });
                } else {
                    let metal = extended.mainMetalType || '';
                    if (!metal && o.product_name) {
                        const p = o.product_name.toLowerCase();
                        if (p.includes('gold')) metal = 'Gold';
                        else if (p.includes('silver')) metal = 'Silver';
                        else if (p.includes('copper')) metal = 'Copper';
                        else if (p.includes('zinc')) metal = 'Zinc';
                        else if (p.includes('iridium')) metal = 'Iridium';
                    }
                    
                    standardOrders.push({
                        id: o.order_number, type: o.type, date: o.date, dueDate: o.due_date,
                        customer: o.customer_name, vendor: o.vendor_id, product: o.product_name, 
                        weight: o.total_weight, qty: o.total_weight,
                        amount: o.total_amount, paidAmount: o.paid_amount, status: o.status,
                        unit: o.weight_unit, remark: remark, timestamp: o.created_at,
                        items: extended.items || [],
                        category: extended.category || '',
                        designSubCategory: extended.designSubCategory || '',
                        assetType: extended.assetType || '',
                        mainMetalType: metal,
                        purity: extended.purity || '',
                        billNo: extended.billNo || '',
                        billImageUrl: extended.billImageUrl || '',
                        discountPercent: extended.discountPercent || '',
                        discountAmount: extended.discountAmount || '',
                        roundOff: extended.roundOff || '',
                        mcPercent: extended.mcPercent || '',
                        mcAmount: extended.mcAmount || '',
                        isFixed: extended.isFixed || false,
                        sourceId: extended.sourceId || ''
                    });
                }
            });
            window.ERP_MEMORY.set('manti_order_records', JSON.stringify(standardOrders));
            try { originalSetItem.call(localStorage, 'manti_order_records', JSON.stringify(standardOrders)); } catch(e) {}
            window.ERP_MEMORY.set('manti_customer_orders', JSON.stringify(customerOrders));
            try { originalSetItem.call(localStorage, 'manti_customer_orders', JSON.stringify(customerOrders)); } catch(e) {}
        } else {
            ensureSeedData('manti_order_records');
            ensureSeedData('manti_customer_orders');
        }

        // 2. Job Works
        if (jobsRes.data && jobsRes.data.length > 0) {
            const mappedJobs = jobsRes.data.map(j => {
                const ext = j.data || {};
                return {
                    jobnum: j.job_no,
                    date: j.date,
                    worker: j.worker_name,
                    item: j.item_name,
                    process: j.process,
                    status: j.status || (j.issue_wt && !j.receive_wt ? '1. Issue' : (j.receive_wt ? '2. Receive' : '1. Issue')),
                    issueWt: j.issue_wt,
                    receiveWt: j.receive_wt,
                    issueLines: ext.issueLines || [],
                    receiveLines: ext.receiveLines || [],
                    issueType: ext.issueType || '',
                    returnType: ext.returnType || '',
                    jobNo: j.job_no,
                    workerId: j.worker_id,
                    workerName: j.worker_name,
                    itemName: j.item_name
                };
            });
            window.ERP_MEMORY.set('manti_jobwork_records', JSON.stringify(mappedJobs));
        } else {
            ensureSeedData('manti_jobwork_records');
        }

        // 3. Invoices & Quotations
        if (invoicesRes.data && invoicesRes.data.length > 0) {
            const invoiceMap = {};
            const quotationMap = {};
            invoicesRes.data.forEach(inv => {
                if (inv.payment_status === 'Quotation' || inv.payment_status === 'Quotation_Draft') {
                    quotationMap[inv.invoice_number] = {
                        quotationData: { quotNum: inv.invoice_number, date: inv.date },
                        customerData: inv.customer_data, items: inv.items,
                        totals: { subtotal: inv.subtotal, taxRate: inv.tax_rate, grandTotal: inv.total_amount },
                        status: inv.payment_status
                    };
                } else {
                    invoiceMap[inv.invoice_number] = {
                        invoiceData: { invoiceNum: inv.invoice_number, date: inv.date },
                        customerData: inv.customer_data, items: inv.items,
                        totals: { subtotal: inv.subtotal, taxRate: inv.tax_rate, grandTotal: inv.total_amount },
                        paymentStatus: inv.payment_status
                    };
                }
            });
            window.ERP_MEMORY.set('manti_saved_invoices', JSON.stringify(invoiceMap));
            window.ERP_MEMORY.set('manti_saved_quotations', JSON.stringify(quotationMap));
        } else {
            ensureSeedData('manti_saved_invoices');
            ensureSeedData('manti_saved_quotations');
        }

        // 4. Vendor KYC
        if (vendorRes.data && vendorRes.data.length > 0) {
            const mappedVendors = vendorRes.data.map(v => ({
                id: v.id, date: v.date, name: v.name, mobile: v.mobile, email: v.email, type: v.company_type,
                address: v.address, city: v.city, state: v.state, pin: v.pin, gst: v.gst, pan: v.pan, msme: v.msme,
                bankName: v.bank_name, bankBranch: v.bank_branch, bankAcc: v.bank_acc, bankIfsc: v.bank_ifsc, bankUpi: v.bank_upi
            }));
            window.ERP_MEMORY.set('manti_vendor_kyc_records', JSON.stringify(mappedVendors));
            try { originalSetItem.call(localStorage, 'manti_vendor_kyc_records', JSON.stringify(mappedVendors)); } catch(e) {}
        } else {
            ensureSeedData('manti_vendor_kyc_records');
        }

        // 5. Supplier KYC
        if (supplierRes.data && supplierRes.data.length > 0) {
            const mappedSuppliers = supplierRes.data.map(v => ({
                id: v.id, date: v.date, name: v.name, mobile: v.mobile, email: v.email, type: v.company_type,
                address: v.address, city: v.city, state: v.state, pin: v.pin, gst: v.gst, pan: v.pan, msme: v.msme,
                bankName: v.bank_name, bankBranch: v.bank_branch, bankAcc: v.bank_acc, bankIfsc: v.bank_ifsc, bankUpi: v.bank_upi
            }));
            window.ERP_MEMORY.set('manti_supplier_kyc_records', JSON.stringify(mappedSuppliers));
        } else {
            ensureSeedData('manti_supplier_kyc_records');
        }

        // 6. Staff Records
        if (staffRes.data && staffRes.data.length > 0) {
            window.ERP_MEMORY.set('manti_staff_records', JSON.stringify(staffRes.data.map(s => s.data)));
        } else {
            ensureSeedData('manti_staff_records');
        }

        // 7. Assets
        if (assetsRes.data && assetsRes.data.length > 0) {
            window.ERP_MEMORY.set('manti_assets', JSON.stringify(assetsRes.data.map(a => a.data)));
        } else {
            ensureSeedData('manti_assets');
        }

        // 8. Delivery Challans
        if (challansRes.data && challansRes.data.length > 0) {
            const mappedChallans = challansRes.data.map(c => ({
                id: c.id, date: c.date, customer: c.customer_name, status: c.status,
                total: c.total_amount, items: c.items
            }));
            window.ERP_MEMORY.set('manti_delivery_challan_records', JSON.stringify(mappedChallans));
        } else {
            ensureSeedData('manti_delivery_challan_records');
        }

        // 9. Payments Made
        if (paymentsRes.data && paymentsRes.data.length > 0) {
            const mappedPayments = paymentsRes.data.map(p => ({
                id: p.id, account: p.account, notes: p.notes,
                vendor: p.vendor, date: p.date, amount: p.amount, mode: p.mode,
                reference: p.reference, applications: p.applications
            }));
            window.ERP_MEMORY.set('manti_payments_made', JSON.stringify(mappedPayments));
        } else {
            ensureSeedData('manti_payments_made');
        }

        // 10. Expenses
        if (expensesRes.data && expensesRes.data.length > 0) {
            const mappedExpenses = expensesRes.data.map(e => {
                let itemsList = [];
                let paidAmount = 0;
                let discount = 0;
                let roundOff = 0;
                let expStatus = 'Payment Pending';
                let discountPercent = '';
                let discountAmount = '';
                let total = (parseFloat(e.amount) || 0) + (parseFloat(e.gst_amount) || 0);

                if (e.items && !Array.isArray(e.items) && e.items.items) {
                    itemsList = e.items.items;
                    paidAmount = parseFloat(e.items.paidAmount) || 0;
                    discount = parseFloat(e.items.discount) || 0;
                    roundOff = parseFloat(e.items.roundOff) || 0;
                    total = parseFloat(e.items.total) || total;
                    expStatus = e.items.status || 'Payment Pending';
                    discountPercent = e.items.discountPercent || '';
                    discountAmount = e.items.discountAmount || '';
                } else if (Array.isArray(e.items)) {
                    itemsList = e.items;
                }

                return {
                    id: e.id, date: e.date, account: e.expense_account, amount: parseFloat(e.amount) || 0,
                    paidThrough: e.paid_through, vendor: e.vendor,
                    gstPercent: e.gst_percent || null, gstAmount: e.gst_amount || null,
                    discount: discount, roundOff: roundOff, paidAmount: paidAmount, total: total,
                    status: expStatus, discountPercent: discountPercent, discountAmount: discountAmount,
                    reference: e.reference, notes: e.notes, billUrl: e.bill_url, items: itemsList
                };
            });
            window.ERP_MEMORY.set('manti_expenses', JSON.stringify(mappedExpenses));
        } else {
            ensureSeedData('manti_expenses');
        }

        // 11. Journal Entries
        if (journalsRes.data && journalsRes.data.length > 0) {
            const mappedJournals = journalsRes.data.map(j => ({
                id: j.id, no: j.id, date: j.date, amount: j.amount, notes: j.description, description: j.description, lines: j.lines
            }));
            window.ERP_MEMORY.set('manti_journal_entries', JSON.stringify(mappedJournals));
        } else {
            ensureSeedData('manti_journal_entries');
        }

        // 12. Bank Accounts
        if (accountsRes.data && accountsRes.data.length > 0) {
            const mappedAccounts = accountsRes.data.map(a => ({
                id: a.id, name: a.account_name, type: a.type, bankName: a.bank_name, number: a.number,
                loanNumber: a.loan_number, emiAmount: a.emi_amount, openingBalance: a.opening_balance, openingDate: a.opening_date
            }));
            window.ERP_MEMORY.set('manti_bank_accounts', JSON.stringify(mappedAccounts));
        } else {
            ensureSeedData('manti_bank_accounts');
        }

        // 13. Stock History
        if (stockRes.data && stockRes.data.length > 0) {
            const cleanStock = stockRes.data.map(s => {
                let note = '';
                let status = '';
                if (s.details && s.details.startsWith('{')) {
                    try {
                        const p = JSON.parse(s.details);
                        note = p.note || '';
                        status = p.status || '';
                    } catch(e) {}
                }

                let formattedDate = s.date;
                if (s.date) {
                    const pd = new Date(s.date);
                    if (!isNaN(pd.getTime())) {
                        formattedDate = pd.toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' }) + ' ' + pd.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                    }
                }

                return {
                    id: s.id,
                    date: formattedDate,
                    type: s.type || '',
                    note: note || s.details || '',
                    status: status,
                    qty: parseFloat(s.qty) || 0,
                    weight: parseFloat(s.weight) || 0,
                    metal: s.metal_type || ''
                };
            });

            window.ERP_MEMORY.set('manti_stock_history', JSON.stringify(cleanStock));
            try { originalSetItem.call(localStorage, 'manti_stock_history', JSON.stringify(cleanStock)); } catch(e){}
        } else {
            ensureSeedData('manti_stock_history');
        }

        // 15. Settings
        if (settingsRes.data) {
            const ignoredKeys = [
                'manti_vendor_kyc_records', 'manti_supplier_kyc_records', 'manti_staff_records',
                'manti_assets', 'manti_delivery_challan_records', 'manti_payments_made',
                'manti_expenses', 'manti_journal_entries', 'manti_bank_accounts', 'manti_stock_history',
                'manti_active_driver_session'
            ];
            settingsRes.data.forEach(s => {
                if (s.setting_key && !ignoredKeys.includes(s.setting_key)) {
                    const strVal = typeof s.setting_value === 'string' ? s.setting_value : JSON.stringify(s.setting_value);
                    window.ERP_MEMORY.set(s.setting_key, strVal);
                    try { originalSetItem.call(localStorage, s.setting_key, strVal); } catch(e){}
                }
            });
        }

        // 16. Designs (with self-healing migration)
        let finalDesigns = [];
        const legacyDesignsObj = (settingsRes.data || []).find(s => s.setting_key === 'manti_designs');
        const legacyDesigns = (legacyDesignsObj && legacyDesignsObj.setting_value) ? legacyDesignsObj.setting_value : [];

        if (designsRes && designsRes.data && designsRes.data.length > 0) {
            finalDesigns = designsRes.data.map(d => {
                const leg = legacyDesigns.find(l => l.id === d.id) || {};
                return {
                    id: d.id, category: d.category, subCategory: d.sub_category || leg.subCategory,
                    weight: d.weight, size: d.size, imageUrl: d.image_url || leg.imageUrl, timestamp: d.created_at,
                    designerName: leg.designerName || '',
                    designType: leg.designType || 'Mold',
                    purchaseValue: leg.purchaseValue || null,
                    depreciation: leg.depreciation || null,
                    _sourcePO: leg._sourcePO || ''
                };
            });
        } else if (legacyDesigns.length > 0) {
            console.log("Restoring designs from settings...");
            finalDesigns = legacyDesigns;
            // Silently push to the designs table
            await window.supabase.from('designs').upsert(finalDesigns.map(d => ({
                id: d.id, category: d.category, sub_category: d.subCategory || null,
                weight: parseFloat(d.weight) || 0, size: d.size || null,
                image_url: d.imageUrl || null
            })), { onConflict: 'id' });
        }
        if (finalDesigns.length > 0) {
            window.ERP_MEMORY.set('manti_designs', JSON.stringify(finalDesigns));
            try { originalSetItem.call(localStorage, 'manti_designs', JSON.stringify(finalDesigns)); } catch(e) {}
        } else {
            ensureSeedData('manti_designs');
        }

        // 17. Trees (with self-healing migration)
        let finalTrees = [];
        if (treesRes && treesRes.data && treesRes.data.length > 0) {
            finalTrees = treesRes.data.map(t => ({
                id: t.id, treeNo: t.tree_no, date: t.date,
                totalWeight: t.total_weight, designs: t.designs, notes: t.notes, timestamp: t.created_at
            }));
        } else {
            // Check if it exists in settings (legacy)
            const legacy = (settingsRes.data || []).find(s => s.setting_key === 'manti_trees');
            if (legacy && legacy.setting_value) {
                console.log("Found legacy trees in settings. Migrating...");
                finalTrees = legacy.setting_value;
                await window.supabase.from('trees').upsert(finalTrees.map(t => ({
                    id: t.id, tree_no: t.treeNo, date: t.date,
                    total_weight: parseFloat(t.totalWeight) || 0,
                    designs: t.designs || [],
                    notes: t.notes || null
                })), { onConflict: 'id' });
            }
        }
        if (finalTrees.length > 0) {
            window.ERP_MEMORY.set('manti_trees', JSON.stringify(finalTrees));
            try { originalSetItem.call(localStorage, 'manti_trees', JSON.stringify(finalTrees)); } catch(e) {}
        } else {
            ensureSeedData('manti_trees');
        }
        function ensureSeedData(k) {
            let val = originalGetItem.call(localStorage, k);
            if (!val || val === '[]' || val === '{}') {
                if (window.MANTI_SEED_DATA && window.MANTI_SEED_DATA[k]) {
                    val = JSON.stringify(window.MANTI_SEED_DATA[k]);
                    try { originalSetItem.call(localStorage, k, val); } catch(e) {}
                }
            }
            if (val) {
                window.ERP_MEMORY.set(k, val);
            }
            return val;
        }

        const localKeys = [
            'manti_order_records', 'manti_customer_orders', 'manti_jobwork_records',
            'manti_saved_invoices', 'manti_saved_quotations', 'manti_vendor_kyc_records',
            'manti_supplier_kyc_records', 'manti_staff_records', 'manti_assets',
            'manti_delivery_challan_records', 'manti_payments_made', 'manti_expenses',
            'manti_journal_entries', 'manti_bank_accounts', 'manti_stock_history',
            'manti_designs', 'manti_trees'
        ];

        localKeys.forEach(k => {
            if (!window.ERP_MEMORY.has(k) || window.ERP_MEMORY.get(k) === '[]') {
                ensureSeedData(k);
            }
        });
    } catch (e) {
        console.error("%c[ERP DEBUG] Cloud Fetch CRASHED or Timed Out!", "color: #f87171; font-weight: bold;", e);
        
        function ensureSeedData(k) {
            let val = originalGetItem.call(localStorage, k);
            if (!val || val === '[]' || val === '{}') {
                if (window.MANTI_SEED_DATA && window.MANTI_SEED_DATA[k]) {
                    val = JSON.stringify(window.MANTI_SEED_DATA[k]);
                    try { originalSetItem.call(localStorage, k, val); } catch(e) {}
                }
            }
            if (val) {
                window.ERP_MEMORY.set(k, val);
            }
            return val;
        }

        const localKeys = [
            'manti_order_records', 'manti_customer_orders', 'manti_jobwork_records',
            'manti_saved_invoices', 'manti_saved_quotations', 'manti_vendor_kyc_records',
            'manti_supplier_kyc_records', 'manti_staff_records', 'manti_assets',
            'manti_delivery_challan_records', 'manti_payments_made', 'manti_expenses',
            'manti_journal_entries', 'manti_bank_accounts', 'manti_stock_history',
            'manti_designs', 'manti_trees'
        ];
        localKeys.forEach(k => {
            ensureSeedData(k);
        });
    }

    // Debug: Log final ERP_MEMORY state
    const memKeys = [];
    window.ERP_MEMORY.forEach((v, k) => {
        try {
            const p = JSON.parse(v);
            const len = Array.isArray(p) ? p.length : (typeof p === 'object' && p !== null ? Object.keys(p).length : '(scalar)');
            memKeys.push(`${k}: ${len}`);
        } catch { memKeys.push(`${k}: ${v ? v.length + ' chars' : 'null'}`); }
    });
    console.log("%c[ERP DEBUG] ERP_MEMORY final state (%d keys):", "color: #fbbf24; font-weight: bold;", window.ERP_MEMORY.size, '\n  ' + memKeys.join('\n  '));

    console.log("%c[ERP DEBUG] Dispatching CloudDataLoaded event NOW", "color: #38bdf8; font-weight: bold;");
    window.isCloudDataLoaded = true;
    // Boot the main ERP scripts natively
    document.dispatchEvent(new Event('CloudDataLoaded'));
};

// Start the fetch process immediately when DOM is ready or minimally parsed
if (document.readyState === 'complete' || document.readyState === 'interactive') {
    setTimeout(() => {
        if (!window.isCloudDataLoaded) {
            window.fetchEverythingFromCloud();
        }
    }, 1);
} else {
    document.addEventListener('DOMContentLoaded', () => {
        window.fetchEverythingFromCloud();
    });
}

    // Periodic Background Poller (5s) for Live Multi-Device Synchronization
    setInterval(async () => {
        if (!window.supabase || (window.mantiSyncPromises && window.mantiSyncPromises.length > 0)) return;
        try {
            const { data: settings } = await window.supabase.from('settings').select('*');
            if (settings && settings.length > 0) {
                let hasChanges = false;
                settings.forEach(s => {
                    if (!s.setting_key || s.setting_key === 'manti_active_driver_session') return;
                    const cloudStr = typeof s.setting_value === 'string' ? s.setting_value : JSON.stringify(s.setting_value);
                    const currentRAM = window.ERP_MEMORY.get(s.setting_key);
                    if (cloudStr !== currentRAM) {
                        window.ERP_MEMORY.set(s.setting_key, cloudStr);
                        try { originalSetItem.call(localStorage, s.setting_key, cloudStr); } catch (e) {}
                        hasChanges = true;
                    }
                });
                if (hasChanges) {
                    console.log("[Supabase Sync] Received real-time cloud data from another device!");
                    document.dispatchEvent(new Event('CloudDataLoaded'));
                }
            }
        } catch (e) {
            // Quietly handle network blips
        }
    }, 5000);
