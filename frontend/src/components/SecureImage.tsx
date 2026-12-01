import React from 'react';
import { useMediaUrl } from '../mediaUrl';

interface SecureImageProps {
  objectKey?: string | null;
  alt: string;
  className?: string;
  title?: string;
}

/**
 * Renders an image from the private bucket. The signed URL is fetched after
 * render, so a same-sized placeholder box is shown until it is ready.
 */
export const SecureImage: React.FC<SecureImageProps> = ({ objectKey, alt, className, title }) => {
  const url = useMediaUrl(objectKey);

  if (!url) {
    return <div className={className} aria-hidden="true" />;
  }

  return <img src={url} alt={alt} className={className} title={title} />;
};
