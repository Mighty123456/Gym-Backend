const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const { protect, requireAccess } = require('../middleware/auth');
const { handleUploadError } = require('../middleware/upload');
const { cacheResponse } = require('../middleware/cache');

// Multer Config
const storage = multer.memoryStorage();
const { sanitizeMultipart } = require('../middleware/sanitize');
const upload = sanitizeMultipart(multer({
    storage,
    limits: { fileSize: 5 * 1024 * 1024, files: 1 }, // 5MB limit
    // Product images only
    fileFilter: (req, file, cb) => {
        const okMime = /^image\/(jpeg|jpg|png|webp)$/i.test(file.mimetype);
        const okExt = /\.(jpe?g|png|webp)$/i.test(path.extname(file.originalname || ''));
        if (okMime && okExt) return cb(null, true);
        cb(new Error('Only .jpg, .jpeg, .png and .webp images are allowed'));
    }
}));
const {
    createCategory,
    getCategories,
    createProduct,
    getProducts,
    updateProduct,
    deleteProduct,
    createSale,
    getSales,
    addPayment,
    approveSale,
    rejectSale
} = require('../controllers/storeController');

// --- PUBLIC ROUTES ---
// Anyone can view the store and buy products
router.get('/products', cacheResponse(30), getProducts);
router.get('/categories', cacheResponse(30), getCategories);
router.post('/sales', createSale); // Public checkout

// --- ADMIN ROUTES ---
// Protected routes for managing the store
router.use(protect); // Apply auth middleware to all routes below

// handleUploadError turns a rejected/oversized file into a 400 instead of a 500
router.post('/products', requireAccess({ action: 'manageStoreProducts' }), upload.single('image'), handleUploadError, createProduct);
router.put('/products/:id', requireAccess({ action: 'manageStoreProducts' }), upload.single('image'), handleUploadError, updateProduct);
router.delete('/products/:id', requireAccess({ action: 'manageStoreProducts' }), deleteProduct);

router.post('/categories', requireAccess({ action: 'manageStoreProducts' }), createCategory);

router.get('/sales', getSales); // Admin needs to see all sales
router.post('/payments', addPayment); // Admin adding manual payments
router.put('/sales/:id/approve', approveSale);
router.put('/sales/:id/reject', rejectSale);

module.exports = router;
