// Inline stroke icons on a 16px grid. Names are the Cloudscape iconName values the pages use, plus the
// FontAwesome icons they import (FA_ICON_NAMES maps those). No icon font, no dependency.
import React from 'react';

const circle = (cx: number, cy: number, r: number) => `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;
const ring = circle(8, 8, 6.25);
const sheet = 'M4 1.5h5l3.5 3.5v9a.5.5 0 0 1-.5.5H4a.5.5 0 0 1-.5-.5V2a.5.5 0 0 1 .5-.5zM9 1.5V5h3.5';
const box = 'M3 2.5h10a1.5 1.5 0 0 1 1.5 1.5v8a1.5 1.5 0 0 1-1.5 1.5H3A1.5 1.5 0 0 1 1.5 12V4A1.5 1.5 0 0 1 3 2.5z';

export const ICONS = {
    'add-plus': 'M8 3v10M3 8h10',
    'angle-down': 'M4 6l4 4 4-4',
    'angle-up': 'M4 10l4-4 4 4',
    'angle-left': 'M10 4L6 8l4 4',
    'angle-right': 'M6 4l4 4-4 4',
    'arrow-up': 'M8 13V3M4.5 6.5L8 3l3.5 3.5',
    'arrow-down': 'M8 3v10M4.5 9.5L8 13l3.5-3.5',
    'sort': 'M5 6l3-3 3 3M5 10l3 3 3-3',
    'bug': 'M5.5 6.5h5v3.5a2.5 2.5 0 0 1-5 0zM6 6.5V5a2 2 0 0 1 4 0v1.5M2.5 9h3M10.5 9h3M3 5.5L5.5 7M13 5.5L10.5 7M3 13l2.6-1.6M13 13l-2.6-1.6',
    'calendar': 'M3 3h10a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM2 6.5h12M5.5 1.5v3M10.5 1.5v3',
    'check': 'M3 8.5l3 3 7-7',
    'clock': 'M8 2a6 6 0 1 1 0 12A6 6 0 0 1 8 2zM8 4.5V8l2.5 1.5',
    'close': 'M4 4l8 8M12 4l-8 8',
    'command-prompt': `${box}M4.5 6.5L6.5 8l-2 1.5M8 10h3.5`,
    'copy': 'M7 5.5h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1zM3.5 10.5H3a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1V4',
    'desktop': 'M2.5 2.5h11a1 1 0 0 1 1 1V10a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1V3.5a1 1 0 0 1 1-1zM5.5 14h5M8 11v3',
    'download': 'M8 2v8M4.5 6.5L8 10l3.5-3.5M2.5 13.5h11',
    'edit': 'M10.5 2.5l3 3L6 13H3v-3zM9 4l3 3',
    'expand': 'M9.5 2.5h4v4M13.5 2.5L9 7M6.5 13.5h-4v-4M2.5 13.5L7 9',
    'external': 'M9 2.5h4.5V7M13.5 2.5l-6 6M11.5 9.5v3a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h3',
    'file': sheet,
    'file-audio': `${sheet}M7 12.5V9l3-.8v3.3${circle(6.2, 12.5, 0.8)}${circle(9.2, 11.5, 0.8)}`,
    'file-code': `${sheet}M6.5 8.5L5 10l1.5 1.5M9.5 8.5L11 10l-1.5 1.5`,
    'file-csv': `${sheet}M5 8h6v4.5H5zM5 10.25h6M8 8v4.5`,
    'file-excel': `${sheet}M5.5 8l5 4.5M10.5 8l-5 4.5`,
    'file-image': `${sheet}M5 12.5l2-2 1.5 1.5 1-1 1.5 1.5${circle(6.5, 8.5, 0.75)}`,
    'file-lines': `${sheet}M5.5 8h5M5.5 10h5M5.5 12h3`,
    'file-pdf': `${sheet}M5.5 12.5V8.5h1.5a1.2 1.2 0 0 1 0 2.4H5.5M9.5 12.5V8.5h1.5`,
    'file-powerpoint': `${sheet}M6.5 12.5V8h1.75a1.5 1.5 0 0 1 0 3H6.5`,
    'file-video': `${sheet}M6.5 8.5v4l3.5-2z`,
    'file-word': `${sheet}M5 8l1.2 4.5L8 9.5l1.8 3L11 8`,
    'file-zipper': `${sheet}M7 2v1M8 3.5v1M7 5v1M8 6.5v1M7 9h2v2.5H7z`,
    'filter': 'M2 3h12l-4.5 5.5V13l-3 1.5v-6z',
    'folder': 'M2.5 3.5h3.5l1.5 1.5h6a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1z',
    'image': `${box}M1.5 11.5l4-4 3 3 2-2 4 4${circle(5.5, 6, 1.25)}`,
    'info': 'M8 7v5.5M8 4v.01',
    'menu': 'M2.5 4h11M2.5 8h11M2.5 12h11',
    'moon': 'M13 9.5A5.5 5.5 0 0 1 6.5 3a5.5 5.5 0 1 0 6.5 6.5z',
    'more': 'M8 3.5v.01M8 8v.01M8 12.5v.01',
    'notification': 'M4 11V7a4 4 0 0 1 8 0v4l1.5 1.5h-11zM6.5 13.5a1.5 1.5 0 0 0 3 0',
    'play': 'M5 3l8 5-8 5z',
    'power': 'M8 2v6M4.5 4.5a5 5 0 1 0 7 0',
    'refresh': 'M13 8a5 5 0 1 1-1.46-3.54M13 2.5V5h-2.5',
    'remove': `${ring}M5.5 8h5`,
    'search': `${circle(7, 7, 4.5)}M10.5 10.5L14 14`,
    'settings': `${circle(8, 8, 2)}${circle(8, 8, 4.75)}M8 1.5v1.75M8 12.75v1.75M1.5 8h1.75M12.75 8h1.75M3.4 3.4l1.25 1.25M11.35 11.35l1.25 1.25M3.4 12.6l1.25-1.25M11.35 4.65l1.25-1.25`,
    'share': 'M10 2.5h3.5V6M13.5 2.5L9 7M12 9.5v3a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3',
    'spinner': 'M8 1.75A6.25 6.25 0 1 1 1.75 8',
    'star': 'M8 1.8l1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.6l-3.8 2 .7-4.3-3.1-3 4.3-.6z',
    'status-in-progress': `${ring}M5.2 8v.01M8 8v.01M10.8 8v.01`,
    'status-info': `${ring}M8 7.5v3.5M8 5.2v.01`,
    'status-negative': `${ring}M6 6l4 4M10 6l-4 4`,
    'status-pending': `${ring}M8 4.75V8l2.25 1.5`,
    'status-positive': `${ring}M5.5 8.2l1.8 1.8 3.2-3.5`,
    'status-stopped': `${ring}M5.5 8h5`,
    'status-warning': 'M8 2l6.5 11.5h-13zM8 6.5v3M8 11.5v.01',
    'stop': 'M5 4h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z',
    'stop-circle': `${ring}M6.5 6h3a.5.5 0 0 1 .5.5v3a.5.5 0 0 1-.5.5h-3a.5.5 0 0 1-.5-.5v-3a.5.5 0 0 1 .5-.5z`,
    'sun': `${circle(8, 8, 2.75)}M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1`,
    'trash': 'M2.5 4h11M6 4V2.5h4V4M4 4l.7 9.5a1 1 0 0 0 1 .9h4.6a1 1 0 0 0 1-.9L12 4M6.5 6.5v5M9.5 6.5v5',
    'undo': 'M4 6.5h6.5a3 3 0 0 1 0 6H6M6.5 4L4 6.5 6.5 9',
    'upload': 'M8 10V2M4.5 5.5L8 2l3.5 3.5M2.5 13.5h11',
    'user-profile': `${circle(8, 5.5, 2.75)}M2.5 14a5.5 5.5 0 0 1 11 0`,
    'window-close': `${box}M6 6l4 4M10 6l-4 4`,
    'zoom-in': `${circle(7, 7, 4.5)}M14 14l-3.5-3.5M5 7h4M7 5v4`,
    'zoom-out': `${circle(7, 7, 4.5)}M14 14l-3.5-3.5M5 7h4`
} as const;

export type IconName = keyof typeof ICONS;

/** FontAwesome icons imported in src today, by the name to use instead. */
export const FA_ICON_NAMES: Record<string, IconName> = {
    faAdd: 'add-plus', faBug: 'bug', faCheck: 'check', faCheckCircle: 'status-positive', faCircleMinus: 'remove',
    faClock: 'status-pending', faCopy: 'copy', faDesktop: 'desktop', faDownload: 'download', faEdit: 'edit',
    faExternalLinkAlt: 'external', faFile: 'file', faFileAudio: 'file-audio', faFileCode: 'file-code', faFileCsv: 'file-csv',
    faFileExcel: 'file-excel', faFileImage: 'file-image', faFileLines: 'file-lines', faFilePdf: 'file-pdf',
    faFilePowerpoint: 'file-powerpoint', faFileVideo: 'file-video', faFileWord: 'file-word', faFileZipper: 'file-zipper',
    faFolder: 'folder', faGear: 'settings', faImage: 'image', faInfo: 'info', faPlay: 'play', faPowerOff: 'power',
    faRefresh: 'refresh', faRemove: 'close', faShareFromSquare: 'share', faSpinner: 'spinner', faStar: 'star',
    faStop: 'stop', faStopCircle: 'stop-circle', faTrash: 'trash', faUndo: 'undo', faWindowClose: 'window-close'
};

const SIZES = {small: 12, normal: 16, medium: 20, big: 24, large: 32};

export interface IconProps {
    name: IconName;
    size?: keyof typeof SIZES | number;
    /** omit for decorative icons; set when the icon is the only label */
    ariaLabel?: string;
    className?: string;
}

export function Icon({name, size = 'normal', ariaLabel, className}: IconProps) {
    const px = typeof size === 'number' ? size : SIZES[size];
    return <svg className={`ui-icon${name === 'spinner' ? ' ui-icon--spin' : ''}${className ? ` ${className}` : ''}`} viewBox="0 0 16 16" width={px} height={px}
        fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round"
        role={ariaLabel ? 'img' : undefined} aria-label={ariaLabel} aria-hidden={ariaLabel ? undefined : true} focusable="false">
        <path d={ICONS[name] ?? ICONS['status-info']}/>
    </svg>;
}
