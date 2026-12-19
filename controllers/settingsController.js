const Settings = require('../models/Settings');
const { clearSettingsCache, getSettings: getCachedSettingsRaw, isOfferLive } = require('../utils/formatters');
const { getBranding } = require('../utils/branding');

const VALID_HEX = /^#[0-9a-fA-F]{6}$/;
const VALID_SURFACES = new Set(['slate', 'zinc', 'stone']);
const VALID_SOURCES = new Set(['preset', 'logo', 'custom']);
const VALID_PWA_MODES = new Set(['dark', 'light', 'tinted']);
const SURFACE_DARK_HEX = { slate: '#020617', zinc: '#09090b', stone: '#0c0a09' };

// Transform a Cloudinary logo URL into exact PNG PWA icon dimensions while keeping fallback icons intact
const cloudinaryIconUrl = (logoUrl, size, bgHexNoHash) => {
  if (!logoUrl || typeof logoUrl !== 'string') return '';
  const match = logoUrl.match(/^(https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload)(\/.+)$/);
  if (!match) return '';
  return `${match[1]}/c_pad,w_${size},h_${size},b_rgb:${bgHexNoHash},f_png${match[2]}`;
};

const buildManifestIcons = (logoUrl, darkBgHex) => {
  const bgNoHash = (darkBgHex || '#020617').replace('#', '');
  const i192 = cloudinaryIconUrl(logoUrl, 192, bgNoHash);
  const i512 = cloudinaryIconUrl(logoUrl, 512, bgNoHash);
  if (i192 && i512) {
    return {
      icon192: i192,
      icons: [
        { src: i192, sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: i512, sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: i512, sizes: '512x512', type: 'image/png', purpose: 'maskable' }
      ]
    };
  }
  return {
    icon192: '/icons/icon-192.png',
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
    ]
  };
};

// Public endpoints (pricing / gym info / offers) are hit on every website page load.
// Serve them from the 5-minute settings cache in utils/formatters (cleared on update)
// instead of querying MongoDB each time; fall back to the DB if the cache is empty.
const getPublicSettings = async () => (await getCachedSettingsRaw()) || Settings.getSettings();

// Let browsers/CDNs reuse public settings briefly (price/plan edits show within ~15s)
const setPublicCache = (res) => res.set('Cache-Control', 'public, max-age=15, stale-while-revalidate=30');

// Get settings (public for plan pricing, protected for full settings)
exports.getSettings = async (req, res) => {
  try {
    const settings = await Settings.getSettings();

    // If not authenticated, only return plan pricing
    if (!req.user) {
      return res.status(200).json({
        status: 'success',
        data: {
          planPricing: settings.planPricing
        }
      });
    }

    // If authenticated, return all settings
    res.status(200).json({
      status: 'success',
      data: settings
    });
  } catch (error) {
    console.error('Error fetching settings:', error);
    res.status(500).json({
      status: 'error',
      message: 'Failed to fetch settings',
      error: error.message
    });
  }
};

// Update settings (protected)
exports.updateSettings = async (req, res) => {
  try {
    let settings = await Settings.findOne();

    if (!settings) {
      settings = await Settings.create({});
    }

    // Update only provided fields
    const {
      planPricing,
      gymInfo,
      emailSettings,
      notificationSettings,
      systemPreferences
    } = req.body;

    if (planPricing) {
      // Build audit record: capture what changed before overwriting
      const previousPrices = {};
      const newPrices = {};
      const changes = [];

      const planKeys = new Set([
        ...Object.keys(planPricing),
        ...(settings.planPricing ? [...settings.planPricing.keys()] : [])
      ]);

      for (const plan of planKeys) {
        const oldPrice = settings.planPricing ? (settings.planPricing.get(plan) ?? null) : null;
        const newPrice = planPricing[plan] !== undefined ? Number(planPricing[plan]) : null;
        if (newPrice !== null && (!Number.isFinite(newPrice) || newPrice <= 0)) {
          return res.status(400).json({
            status: 'error',
            message: `Plan price for "${plan}" must be greater than 0.`
          });
        }

        if (oldPrice !== null) previousPrices[plan] = oldPrice;
        if (newPrice !== null) newPrices[plan] = newPrice;

        // Only log plans where the price actually changed
        if (newPrice !== null && oldPrice !== newPrice) {
          changes.push({ plan, from: oldPrice ?? 0, to: newPrice });
        } else if (newPrice === null && oldPrice !== null) {
          // Plan deleted — record it too (to: null = removed) so the audit trail is complete
          changes.push({ plan, from: oldPrice, to: null });
        }
      }

      // Only append to history if at least one price actually changed
      if (changes.length > 0) {
        if (!settings.priceHistory) settings.priceHistory = [];
        settings.priceHistory.push({
          changedAt: new Date(),
          previousPrices,
          newPrices,
          changes
        });
      }

      settings.planPricing = planPricing;
      // Mongoose won't auto-detect changes to a Map field when assigned a plain
      // object — markModified forces Mongoose to include it in the next save().
      settings.markModified('planPricing');
    }

    if (gymInfo) {
      // Prevent gymFoundedDate from being updated to keep it as the true system inception date
      const { gymFoundedDate, ...gymInfoUpdate } = gymInfo;
      if (gymInfoUpdate.theme && typeof gymInfoUpdate.theme === 'object') {
        const nextTheme = {};
        if (gymInfoUpdate.theme.primaryHex !== undefined) {
          const hex = String(gymInfoUpdate.theme.primaryHex).trim();
          if (!VALID_HEX.test(hex)) {
            return res.status(400).json({ status: 'error', message: 'Invalid theme primaryHex. Expected #RRGGBB format.' });
          }
          nextTheme.primaryHex = hex.toLowerCase();
        }
        if (gymInfoUpdate.theme.surface !== undefined) {
          const surface = String(gymInfoUpdate.theme.surface).trim();
          if (!VALID_SURFACES.has(surface)) {
            return res.status(400).json({ status: 'error', message: 'Invalid theme surface preset.' });
          }
          nextTheme.surface = surface;
        }
        if (gymInfoUpdate.theme.source !== undefined) {
          const source = String(gymInfoUpdate.theme.source).trim();
          if (!VALID_SOURCES.has(source)) {
            return res.status(400).json({ status: 'error', message: 'Invalid theme source.' });
          }
          nextTheme.source = source;
        }
        if (gymInfoUpdate.theme.pwaMode !== undefined) {
          const pwaMode = String(gymInfoUpdate.theme.pwaMode).trim();
          if (!VALID_PWA_MODES.has(pwaMode)) {
            return res.status(400).json({ status: 'error', message: 'Invalid theme pwaMode.' });
          }
          nextTheme.pwaMode = pwaMode;
        }
        gymInfoUpdate.theme = nextTheme;
      }
      if (gymInfoUpdate.geofence && typeof gymInfoUpdate.geofence === 'object') {
        const g = gymInfoUpdate.geofence;
        const nextGeo = {};
        if (g.enabled !== undefined) nextGeo.enabled = Boolean(g.enabled);
        if (g.latitude !== undefined && g.latitude !== null && g.latitude !== '') {
          const lat = Number(g.latitude);
          if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
            return res.status(400).json({ status: 'error', message: 'Invalid geofence latitude (-90 to 90).' });
          }
          nextGeo.latitude = lat;
        } else if (g.latitude === null || g.latitude === '') {
          nextGeo.latitude = null;
        }
        if (g.longitude !== undefined && g.longitude !== null && g.longitude !== '') {
          const lng = Number(g.longitude);
          if (!Number.isFinite(lng) || lng < -180 || lng > 180) {
            return res.status(400).json({ status: 'error', message: 'Invalid geofence longitude (-180 to 180).' });
          }
          nextGeo.longitude = lng;
        } else if (g.longitude === null || g.longitude === '') {
          nextGeo.longitude = null;
        }
        if (g.radiusMeters !== undefined) {
          const r = Number(g.radiusMeters);
          if (!Number.isFinite(r) || r < 20 || r > 2000) {
            return res.status(400).json({ status: 'error', message: 'Geofence radius must be between 20 and 2000 meters.' });
          }
          nextGeo.radiusMeters = Math.round(r);
        }
        gymInfoUpdate.geofence = nextGeo;
      }
      // Deep-merge nested objects (footer.openingHours, footer.socialLinks…): a shallow spread
      // wiped every footer field the client didn't resend
      const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);
      const deepMerge = (base, patch) => {
        const out = { ...(isObj(base) ? base : {}) };
        for (const [k, v] of Object.entries(patch || {})) {
          out[k] = isObj(v) && isObj(out[k]) ? deepMerge(out[k], v) : v;
        }
        return out;
      };
      const currentGymInfo = settings.toObject().gymInfo || {};
      settings.gymInfo = deepMerge(currentGymInfo, gymInfoUpdate);
      settings.markModified('gymInfo');
    }

    if (req.body.paymentSettings) {
      const upiVpa = String(req.body.paymentSettings.upiVpa ?? settings.paymentSettings?.upiVpa ?? '').trim();
      const upiPayeeName = String(req.body.paymentSettings.upiPayeeName ?? settings.paymentSettings?.upiPayeeName ?? '').trim();
      if (upiVpa && !/^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z][a-zA-Z0-9]{1,64}$/.test(upiVpa)) {
        return res.status(400).json({ status: 'error', message: 'Invalid UPI ID. Expected format like name@bank.' });
      }
      settings.paymentSettings = { upiVpa, upiPayeeName };
      settings.markModified('paymentSettings');
    }

    if (emailSettings) {
      settings.emailSettings = { ...settings.emailSettings, ...emailSettings };
    }

    if (notificationSettings) {
      settings.notificationSettings = { ...settings.notificationSettings, ...notificationSettings };
    }

    if (systemPreferences) {
      settings.systemPreferences = { ...settings.systemPreferences, ...systemPreferences };
    }

    if (req.body.offers) {
      if (Array.isArray(req.body.offers)) {
        for (const offer of req.body.offers) {
          const val = Number(offer?.discountValue);
          if (!Number.isFinite(val) || val < 0) {
            return res.status(400).json({ status: 'error', message: 'Offer discount cannot be negative.' });
          }
          if (offer?.discountType === 'percentage' && val > 100) {
            return res.status(400).json({ status: 'error', message: 'Percentage discount cannot exceed 100%.' });
          }
        }
      }
      settings.offers = req.body.offers;
    }

    await settings.save();

    // Clear cache so new settings are used immediately
    clearSettingsCache();

    res.status(200).json({
      status: 'success',
      message: 'Settings updated successfully',
      data: settings
    });
  } catch (error) {
    console.error('Error updating settings:', error);
    res.status(500).json({
      status: 'error',
      message: 'Failed to update settings',
      error: error.message
    });
  }
};

// Get plan pricing only (public endpoint)
exports.getPlanPricing = async (req, res) => {
  try {
    const settings = await getPublicSettings();
    setPublicCache(res);
    res.status(200).json({
      status: 'success',
      data: {
        planPricing: settings.planPricing
      }
    });
  } catch (error) {
    console.error('Error fetching plan pricing:', error);
    res.status(500).json({
      status: 'error',
      message: 'Failed to fetch plan pricing',
      error: error.message
    });
  }
};

// Get gym info only (public endpoint for footer)
exports.getGymInfo = async (req, res) => {
  try {
    const settings = await getPublicSettings();
    setPublicCache(res);
    res.status(200).json({
      status: 'success',
      data: {
        gymInfo: settings.gymInfo
      }
    });
  } catch (error) {
    console.error('Error fetching gym info:', error);
    res.status(500).json({
      status: 'error',
      message: 'Failed to fetch gym info',
      error: error.message
    });
  }
};

// Get active offers only (public endpoint)
exports.getOffers = async (req, res) => {
  try {
    const settings = await getPublicSettings();
    setPublicCache(res);
    // Only offers that are switched on AND not past validUntil (same rule as pricing)
    const now = new Date();
    const activeOffers = (settings.offers || []).filter(o => isOfferLive(o, now));

    res.status(200).json({
      status: 'success',
      data: {
        offers: activeOffers
      }
    });
  } catch (error) {
    console.error('Error fetching offers:', error);
    res.status(500).json({
      status: 'error',
      message: 'Failed to fetch offers',
      error: error.message
    });
  }
};

// Dynamic white-label PWA Web App Manifest per app surface (public | admin | member)
exports.getPwaManifest = async (req, res) => {
  try {
    const appType = String(req.params.app || 'public').toLowerCase();
    if (!['public', 'admin', 'member'].includes(appType)) {
      return res.status(404).json({ status: 'error', message: 'Unknown app manifest' });
    }
    const [settings, brand] = await Promise.all([getPublicSettings(), getBranding()]);
    const savedTheme = settings?.gymInfo?.theme || {};
    const primaryHex = VALID_HEX.test(String(savedTheme.primaryHex || '')) ? String(savedTheme.primaryHex).toLowerCase() : '#f59e0b';
    const surface = VALID_SURFACES.has(savedTheme.surface) ? savedTheme.surface : 'slate';
    const pwaMode = VALID_PWA_MODES.has(savedTheme.pwaMode) ? savedTheme.pwaMode : 'dark';
    const darkBg = SURFACE_DARK_HEX[surface] || '#020617';
    const memberBg = pwaMode === 'dark' ? darkBg : '#f8fafc';
    const memberThemeColor = pwaMode === 'dark' ? darkBg : pwaMode === 'tinted' ? primaryHex : '#ffffff';
    const fullTitle = brand.city && !brand.name.toLowerCase().includes(brand.city.toLowerCase())
      ? `${brand.name} ${brand.city}`
      : brand.name;
    const { icon192, icons } = buildManifestIcons(brand.logoUrl, darkBg);

    let manifest;
    if (appType === 'admin') {
      manifest = {
        name: `${brand.name} Admin - Management Portal`,
        short_name: `${brand.name} Admin`,
        description: `${fullTitle} Admin Management & Member Portal`,
        id: '/admin',
        start_url: '/admin/login',
        scope: '/admin',
        display: 'standalone',
        background_color: darkBg,
        theme_color: primaryHex,
        orientation: 'portrait-primary',
        icons,
        handle_links: 'preferred',
        launch_handler: { client_mode: ['focus-existing', 'navigate-existing', 'auto'] }
      };
    } else if (appType === 'member') {
      manifest = {
        name: `${brand.name} Member`,
        short_name: `${brand.name} Member`,
        description: `${fullTitle} Member Portal - membership, attendance & renewals`,
        id: '/member',
        start_url: '/member',
        scope: '/member',
        display: 'standalone',
        display_override: ['fullscreen', 'standalone'],
        background_color: memberBg,
        theme_color: memberThemeColor,
        orientation: 'portrait-primary',
        icons,
        handle_links: 'preferred',
        launch_handler: { client_mode: ['focus-existing', 'navigate-existing', 'auto'] }
      };
    } else {
      manifest = {
        name: fullTitle,
        short_name: brand.shortName || brand.name,
        description: `${fullTitle} Fitness Center, Store & Member Services`,
        id: '/',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        background_color: darkBg,
        theme_color: primaryHex,
        orientation: 'portrait-primary',
        icons,
        shortcuts: [
          {
            name: 'Admin Portal',
            short_name: 'Admin',
            description: `Open ${brand.name} Admin Management`,
            url: '/admin/login',
            icons: [{ src: icon192, sizes: '192x192', type: 'image/png' }]
          },
          {
            name: 'Join Gym',
            short_name: 'Join',
            description: `Register for ${brand.name} Membership`,
            url: '/join',
            icons: [{ src: icon192, sizes: '192x192', type: 'image/png' }]
          },
          {
            name: 'Supplement Store',
            short_name: 'Store',
            description: 'Browse Supplements & Gym Store',
            url: '/store',
            icons: [{ src: icon192, sizes: '192x192', type: 'image/png' }]
          }
        ],
        handle_links: 'preferred',
        launch_handler: { client_mode: ['focus-existing', 'navigate-existing', 'auto'] }
      };
    }

    res.set('Content-Type', 'application/manifest+json; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=120');
    res.status(200).json(manifest);
  } catch (error) {
    console.error('Error building PWA manifest:', error);
    res.status(500).json({ status: 'error', message: 'Failed to generate manifest' });
  }
};
