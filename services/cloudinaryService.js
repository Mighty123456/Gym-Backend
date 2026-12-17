// Loaded on first use: the SDK adds ~0.3s to every serverless cold start
const getCloudinary = () => require('../config/cloudinaryConfig');

const uploadToCloudinary = async (fileBuffer, fileType, folder = 'gym-users') => {
  try {
    // Validate inputs
    if (!fileBuffer || !fileType) {
      console.error('Invalid inputs to uploadToCloudinary:', {
        hasBuffer: !!fileBuffer,
        fileType
      });
      throw new Error('Invalid file data provided');
    }

    // Log file details
    console.log('File details:', {
      bufferSize: fileBuffer.length,
      fileType,
      folder,
      cloudName: process.env.CLOUDINARY_CLOUD_NAME
    });

    // Stream the raw buffer (avoids a base64 copy that is ~33% larger and slower)
    const result = await new Promise((resolve, reject) => {
      const stream = getCloudinary().uploader.upload_stream(
        { folder, resource_type: 'auto', use_filename: true, unique_filename: true },
        (error, uploaded) => (error ? reject(error) : resolve(uploaded))
      );
      stream.end(Buffer.from(fileBuffer));
    });

    console.log('Cloudinary upload successful:', result.secure_url);
    return result.secure_url;
  } catch (error) {
    // Log detailed error information
    console.error('Cloudinary upload error details:', {
      message: error.message,
      name: error.name,
      code: error.code,
      http_code: error.http_code,
      stack: error.stack
    });

    // Check for specific error types
    if (error.http_code === 401) {
      throw new Error('Cloudinary authentication failed. Please check your API credentials.');
    } else if (error.http_code === 413) {
      throw new Error('File size too large for Cloudinary upload.');
    } else if (error.http_code === 400) {
      throw new Error('Invalid file format or data for Cloudinary upload.');
    }

    throw new Error(`Error uploading image to cloud storage: ${error.message}`);
  }
};

const uploadPDFToCloudinary = async (pdfBuffer, fileName) => {
  try {
    // Validate inputs
    if (!pdfBuffer || !fileName) {
      console.error('Invalid inputs to uploadPDFToCloudinary:', {
        hasBuffer: !!pdfBuffer,
        fileName
      });
      throw new Error('Invalid PDF data provided');
    }

    // Log file details
    console.log('PDF details:', {
      bufferSize: pdfBuffer.length,
      fileName,
      cloudName: process.env.CLOUDINARY_CLOUD_NAME
    });

    // Convert buffer to base64
    const b64 = Buffer.from(pdfBuffer).toString('base64');
    const dataURI = `data:application/pdf;base64,${b64}`;

    console.log('Attempting to upload PDF to Cloudinary');

    // Upload PDF to Cloudinary with specific options
    const result = await getCloudinary().uploader.upload(dataURI, {
      folder: 'gym-receipts',
      public_id: fileName.replace('.pdf', ''),
      resource_type: 'raw',
      format: 'pdf',
      use_filename: true,
      unique_filename: true
    });

    console.log('PDF upload successful:', result.secure_url);
    return result;
  } catch (error) {
    // Log detailed error information
    console.error('Cloudinary PDF upload error details:', {
      message: error.message,
      name: error.name,
      code: error.code,
      http_code: error.http_code,
      stack: error.stack
    });

    // Check for specific error types
    if (error.http_code === 401) {
      throw new Error('Cloudinary authentication failed. Please check your API credentials.');
    } else if (error.http_code === 413) {
      throw new Error('PDF file size too large for Cloudinary upload.');
    } else if (error.http_code === 400) {
      throw new Error('Invalid PDF format or data for Cloudinary upload.');
    }

    throw new Error(`Error uploading PDF to cloud storage: ${error.message}`);
  }
};

const deleteFromCloudinary = async (publicId, resourceType = 'image') => {
  try {
    const result = await getCloudinary().uploader.destroy(publicId, { resource_type: resourceType });
    return result;
  } catch (error) {
    console.error('Cloudinary delete error:', error);
    throw new Error('Error deleting asset from cloud storage');
  }
};

// Cloudinary public id from a delivery URL (null for non-Cloudinary URLs and the default avatar)
const extractCloudinaryPublicId = (url) => {
  if (typeof url !== 'string' || !url.includes('cloudinary.com') || url.includes('default-avatar')) {
    return null;
  }
  const cleanUrl = url.split('?')[0];
  const match = cleanUrl.match(/\/upload\/(?:v\d+\/)?(.+)\.[a-zA-Z0-9]+$/);
  return match ? match[1] : null;
};

/**
 * Upload a document (PDF / TXT / Word) or image attachment. Documents are stored as
 * 'raw' with their extension kept in the public id so the download has the right type.
 * @returns {Promise<{ url: string, publicId: string, resourceType: string }>}
 */
const uploadDocumentToCloudinary = async (buffer, { folder = 'gym-plans', originalName = 'file', isImage = false } = {}) => {
  const path = require('path');
  const ext = path.extname(originalName).toLowerCase();
  const base = path.basename(originalName, ext).replace(/[^a-z0-9_-]+/gi, '_').slice(0, 60) || 'file';
  const options = isImage
    ? { folder, resource_type: 'image', use_filename: true, unique_filename: true }
    : { folder, resource_type: 'raw', public_id: `${base}_${Date.now()}${ext}` };
  const result = await new Promise((resolve, reject) => {
    const stream = getCloudinary().uploader.upload_stream(options, (err, uploaded) => (err ? reject(err) : resolve(uploaded)));
    stream.end(Buffer.from(buffer));
  });
  return { url: result.secure_url, publicId: result.public_id, resourceType: result.resource_type };
};

module.exports = { uploadToCloudinary, uploadPDFToCloudinary, uploadDocumentToCloudinary, deleteFromCloudinary, extractCloudinaryPublicId }; 