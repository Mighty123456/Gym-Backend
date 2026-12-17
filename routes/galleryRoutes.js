const express = require('express');
const router = express.Router();
const galleryController = require('../controllers/galleryController');
const { protect, requireAccess } = require('../middleware/auth');
const { cacheResponse } = require('../middleware/cache');
const multer = require('multer');

// Configure multer for memory storage
const { sanitizeMultipart } = require('../middleware/sanitize');
const upload = sanitizeMultipart(multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 50 * 1024 * 1024, // 50MB limit (videos can be large)
    },
    fileFilter: (req, file, cb) => {
        if (file.mimetype.startsWith('image/') || file.mimetype.startsWith('video/')) {
            cb(null, true);
        } else {
            cb(new Error('Only image and video files are allowed!'), false);
        }
    }
}));

router.post('/upload', protect, requireAccess({ section: 'website-assets' }), upload.single('file'), galleryController.uploadMedia);
router.get('/', cacheResponse(30), galleryController.getAllMedia); // Publicly accessible or protected? User request implies admin adds, but website uses it.
router.delete('/:id', protect, requireAccess({ section: 'website-assets' }), galleryController.deleteMedia);

module.exports = router;
