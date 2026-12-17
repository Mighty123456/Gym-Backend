const mongoose = require('mongoose');

const GallerySchema = new mongoose.Schema({
    url: {
        type: String,
        required: true
    },
    publicId: {
        type: String,
        required: true
    },
    type: {
        type: String,
        enum: ['image', 'video'],
        required: true
    },
    folder: {
        type: String,
        default: 'gym-website-assets'
    },
    uploadedAt: {
        type: Date,
        default: Date.now
    }
});

// getAllMedia: filter by folder, newest first (and newest-first across all folders)
GallerySchema.index({ folder: 1, uploadedAt: -1 });
GallerySchema.index({ uploadedAt: -1 });

module.exports = mongoose.model('Gallery', GallerySchema);
