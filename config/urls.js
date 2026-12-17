/**
 * URL Configuration Utility
 * Centralizes all backend, frontend, and asset URLs.
 */

const getUrls = () => {
    // Primary Logic URL (Vercel is now primary)
    let baseUrl = process.env.BASE_URL || 'https://star-gym-backend.vercel.app';

    // Image/Asset URL (Render)
    const imageBaseUrl = process.env.IMAGE_BASE_URL || 'https://stargym-backend.onrender.com';

    // Frontend URL
    // const frontendUrl = process.env.FRONTEND_URL || 'https://stargym0205.netlify.app';
    const frontendUrl = process.env.FRONTEND_URL || 'https://stargympetlad.netlify.app';

    return {
        baseUrl: baseUrl.replace(/\/+$/, ''),
        imageBaseUrl: imageBaseUrl.replace(/\/+$/, ''),
        frontendUrl: frontendUrl.replace(/\/+$/, '')
    };
};

const urls = getUrls();

module.exports = {
    ...urls,

    /**
     * Helper to get a full URL with fallback logic if needed
     */
    getBackendUrl: (path = '') => {
        const normalizedPath = path.startsWith('/') ? path : `/${path}`;
        return `${urls.baseUrl}${normalizedPath}`;
    },

    /**
     * Helper to get a full asset URL (Render)
     */
    getAssetUrl: (path = '') => {
        const normalizedPath = path.startsWith('/') ? path : `/${path}`;
        return `${urls.imageBaseUrl}${normalizedPath}`;
    },

    /**
     * Helper to get a full frontend URL
     */
    getFrontendUrl: (path = '') => {
        const normalizedPath = path.startsWith('/') ? path : `/${path}`;
        return `${urls.frontendUrl}${normalizedPath}`;
    }
};
