const Gallery = require('../models/Gallery');
const { uploadToCloudinary, deleteFromCloudinary } = require('../services/cloudinaryService');
const { clearCache } = require('../middleware/cache');

exports.uploadMedia = async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ status: 'error', message: 'No file uploaded' });
        }

        const start = Date.now();
        console.log(`[Upload] Starting upload for ${req.file.originalname} (${req.file.mimetype})`);

        // Determine type based on mimetype
        const type = req.file.mimetype.startsWith('video') ? 'video' : 'image';

        // Get folder/section from body, default to 'gym-website-assets' if not provided 
        // We sanitize it to ensure it doesn't contain invalid characters if needed, 
        // but for now simple checking is enough.
        const allowedSections = ['home', 'about', 'gallery', 'gym-website-assets'];
        let folder = req.body.folder || 'gym-website-assets';

        // If the folder is one of our specific sections, we might want to prefix it 
        // or just keep it simple. Let's keep it simple but ensure it's a string.
        if (!folder || typeof folder !== 'string') {
            folder = 'gym-website-assets';
        }

        const url = await uploadToCloudinary(req.file.buffer, req.file.mimetype, folder);

        // Extract public_id for storage (or just store URL and extract later)
        // Cloudinary URLs usually look like: .../upload/v1234/folder/filename.ext
        const parts = url.split('/upload/');
        const versionAndPath = parts[1]; // v123/gym-website-assets/filename.jpg
        const pathParts = versionAndPath.split('/').slice(1); // ['gym-website-assets', 'filename.jpg']
        const publicIdWithExt = pathParts.join('/'); // gym-website-assets/filename.jpg
        const publicId = publicIdWithExt.substring(0, publicIdWithExt.lastIndexOf('.')); // gym-website-assets/filename

        const media = await Gallery.create({
            url,
            publicId,
            type,
            folder
        });

        clearCache('/api/gallery');
        console.log(`[Upload] Completed in ${Date.now() - start}ms`);

        res.status(201).json({
            status: 'success',
            data: media
        });
    } catch (error) {
        console.error('Upload error:', error);
        res.status(500).json({
            status: 'error',
            message: error.message || 'Error uploading media'
        });
    }
};

exports.getAllMedia = async (req, res) => {
    try {
        const { folder } = req.query;
        let query = {};

        if (folder && folder !== 'all') {
            query.folder = folder;
        }

        const media = await Gallery.find(query).sort({ uploadedAt: -1 }).lean();
        res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
        res.status(200).json({
            status: 'success',
            data: media
        });
    } catch (error) {
        res.status(500).json({
            status: 'error',
            message: error.message
        });
    }
};

exports.deleteMedia = async (req, res) => {
    try {
        const { id } = req.params;
        const media = await Gallery.findById(id);

        if (!media) {
            return res.status(404).json({ status: 'error', message: 'Media not found' });
        }

        // Delete from Cloudinary with proper resource_type for videos
        try {
            const resourceType = media.type === 'video' ? 'video' : 'image';
            await deleteFromCloudinary(media.publicId, resourceType);
        } catch (err) {
            console.error('Cloudinary delete error (continuing with DB delete):', err);
        }

        // Delete from DB
        await Gallery.findByIdAndDelete(id);
        clearCache('/api/gallery');

        res.status(200).json({
            status: 'success',
            message: 'Media deleted successfully'
        });
    } catch (error) {
        res.status(500).json({
            status: 'error',
            message: error.message
        });
    }
};
