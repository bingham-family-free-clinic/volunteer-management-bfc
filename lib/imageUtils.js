// Square profile-picture helper.
//
// Scales an image so its shorter side fills `size`, then center-crops the
// longer side — the same result as CSS `object-fit: cover` — and exports it as
// a JPEG. Works with a File from an <input type="file"> or a Blob pulled out
// of a stored onboarding document.
export function squareImage(input, size = 300, quality = 0.82) {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(input)
    const img = new Image()

    img.onload = () => {
      URL.revokeObjectURL(objectUrl)

      const width  = img.naturalWidth
      const height = img.naturalHeight
      if (!width || !height) {
        reject(new Error('Image has no dimensions'))
        return
      }

      const side = Math.min(width, height)
      const sx   = (width  - side) / 2
      const sy   = (height - side) / 2

      const canvas = document.createElement('canvas')
      canvas.width  = size
      canvas.height = size
      const ctx = canvas.getContext('2d')
      if (!ctx) {
        reject(new Error('Could not create image canvas'))
        return
      }

      // Transparent PNGs would otherwise render on black.
      ctx.fillStyle = '#fff'
      ctx.fillRect(0, 0, size, size)
      ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size)

      canvas.toBlob(
        blob => blob ? resolve(blob) : reject(new Error('Image compression failed')),
        'image/jpeg',
        quality
      )
    }

    img.onerror = () => {
      URL.revokeObjectURL(objectUrl)
      reject(new Error('Could not read image'))
    }

    img.src = objectUrl
  })
}
