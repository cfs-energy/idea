// The theme is two attributes on <html> that src/ui/tokens.css keys off. The preference is per
// browser (localStorage idea.theme.dark-mode, default dark, and idea.theme.compact-mode).
export function applyTheme(darkMode: boolean, compactMode: boolean) {
    const root = document.documentElement;
    root.dataset.theme = darkMode ? 'dark' : 'light';
    if (compactMode) root.dataset.density = 'compact';
    else delete root.dataset.density;
}
