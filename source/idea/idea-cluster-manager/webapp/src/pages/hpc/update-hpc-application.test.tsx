import { iconSize } from './update-hpc-application'

// the icon is scaled on a canvas in the page (resizeApplicationIcon); this is the size it is drawn at
describe('application icon size', () => {
    it('fits the longer side in 150 px and keeps the aspect ratio', () => {
        expect(iconSize(600, 300)).toEqual({ width: 150, height: 75 })
        expect(iconSize(300, 600)).toEqual({ width: 75, height: 150 })
    })

    it('never scales a small image up', () => {
        expect(iconSize(64, 48)).toEqual({ width: 64, height: 48 })
    })

    it('keeps a sliver of an image at least one pixel tall', () => {
        expect(iconSize(3000, 1)).toEqual({ width: 150, height: 1 })
    })
})
