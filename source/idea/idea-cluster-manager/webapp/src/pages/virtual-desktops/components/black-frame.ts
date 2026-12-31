/** True when a loaded capture is all but black: the lock screen, which says nothing about the desktop. */
export function isBlackFrame(image: HTMLImageElement): boolean {
    try {
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = 32
        const context = canvas.getContext('2d')
        if (!context) return false
        context.drawImage(image, 0, 0, 32, 32)
        const pixels = context.getImageData(0, 0, 32, 32).data
        // Allow JPEG noise, but require every sampled RGB channel to be near black.
        return pixels.length > 0 && pixels.every((value, index) => index % 4 === 3 || value <= 8)
    } catch {
        // Canvas/decode failures must leave the preview and Connect action usable.
        return false
    }
}
