// Runs as a content script (isolated world) on every *.sharepoint.com page, see manifest.json.
// Adds "Copy download URL" next to every "Download" command (toolbar and right-click / "..." menus).
// It copies pre-signed download URLs (download.aspx?...&tempauth=...) for the selected files, so they can be
// downloaded with curl/wget on another machine without signing in there. The URLs expire after ~1 hour.
// Click: copy the URL(s), one per line. Shift+click: copy `curl` command(s) instead.
if (!window.__itwSharePointLoaded) {
    window.__itwSharePointLoaded = true;
    console.log("Loading SharePoint copy download URL command");

    const label = 'Copy download URL';
    const markerAttribute = 'data-itw-download-url';

    const toast = document.createElement('div');
    toast.style.cssText = [
        'position: fixed', 'left: 50%', 'bottom: 24px', 'transform: translateX(-50%)', 'z-index: 2147483647',
        'max-width: 560px', 'padding: 8px 14px', 'border-radius: 4px', 'background: #242424', 'color: white',
        'font: 13px "Segoe UI", sans-serif', 'white-space: pre-wrap', 'box-shadow: 0 2px 8px rgba(0, 0, 0, .3)',
        'display: none',
    ].join(';');
    let toastTimeoutId = null;
    (document.body || document.documentElement).append(toast);

    let scheduled = false;
    new MutationObserver(() => {
        if (!scheduled) {
            scheduled = true;
            requestAnimationFrame(() => {
                scheduled = false;
                addCommands();
            });
        }
    }).observe(document.documentElement, { childList: true, subtree: true });
    addCommands();

    function addCommands() {
        for (const download of document.querySelectorAll('[role="menuitem"][data-automationid="downloadCommand"]')) {
            // In the right-click menu, each command is a <button> inside its own <li>.
            const item = download.closest('li.ms-ContextualMenu-item') || download;
            if (item.nextElementSibling?.hasAttribute(markerAttribute)) {
                continue;
            }
            item.after(createCommand(item, download));
        }
    }

    /**
     * A copy of SharePoint's "Download" command, so it gets the same look, with our own label and click handler.
     * The copy has none of React's handlers, so clicking it does not trigger a download.
     * @param {Element} item the element to copy ("Download" button, or its <li> in menus)
     * @param {Element} download the "Download" button itself
     */
    function createCommand(item, download) {
        const copy = item.cloneNode(true);
        copy.setAttribute(markerAttribute, '');

        const button = item === download ? copy : copy.querySelector('[role="menuitem"]');
        for (const attribute of ['data-automationid', 'data-id', 'data-actions', 'aria-posinset', 'aria-setsize', 'id']) {
            button.removeAttribute(attribute);
        }
        button.setAttribute('aria-label', label);
        button.title = `${label} (valid ~1 hour)\nShift+click: copy curl command(s)`;

        // Replace only the label's text node, so the icon next to it is kept.
        // Icons are <i> elements, sometimes holding a font glyph as text.
        const walker = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
            const node = walker.currentNode;
            if (node.nodeValue.trim() && !node.parentElement.closest('i')) {
                node.nodeValue = label;
                break;
            }
        }

        button.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            const asCurl = event.shiftKey;
            const paths = getSelectedFilePaths();
            closeMenus(button);
            copyDownloadUrls(paths, asCurl).catch(error => {
                console.error(error);
                showToast(`Copy download URL failed: ${error.message}`, true);
            });
        });

        return copy;
    }

    function closeMenus(button) {
        if (button.closest('.ms-ContextualMenu')) {
            button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
        }
    }

    async function copyDownloadUrls(paths, asCurl) {
        if (!paths.length) {
            showToast('No file selected.', true);
            return;
        }

        const results = await Promise.all(paths.map(getDownloadUrl));
        const ok = results.filter(x => x.url);
        const failed = results.filter(x => !x.url);

        if (ok.length) {
            const text = ok
                .map(x => asCurl ? `curl -L -o ${shellQuote(x.name)} ${shellQuote(x.url)}` : x.url)
                .join('\n');
            await navigator.clipboard.writeText(text);
        }

        const lines = [];
        if (ok.length) {
            const what = asCurl ? 'curl command' : 'download URL';
            lines.push(ok.length === 1
                ? `Copied ${what} for ${ok[0].name} (valid ~1 hour)`
                : `Copied ${ok.length} ${what}s (valid ~1 hour)`);
        }
        lines.push(...failed.map(x => `Skipped ${x.name}: ${x.error}`));
        showToast(lines.join('\n'), !ok.length);
    }

    /**
     * Server-relative paths of the selected rows, or of the file open in the preview.
     * @returns {string[]}
     */
    function getSelectedFilePaths() {
        const params = new URLSearchParams(location.search);

        const selectedNames = [...document.querySelectorAll('[role="row"][aria-selected="true"]')]
            .filter(row => row.dataset.automationid !== 'row-header')
            .map(row => row.querySelector('[data-id="heroField"]')?.textContent.trim())
            .filter(Boolean);

        if (selectedNames.length) {
            const folder = getCurrentFolderPath();
            if (!folder) {
                throw new Error('Could not find the current folder path.');
            }
            return selectedNames.map(name => `${folder}/${name}`);
        }

        // File preview: ?id=<file path>&parent=<folder path>
        const id = params.get('id');
        if (id && params.has('parent')) {
            return [id];
        }

        return [];
    }

    /**
     * @returns {string|null} server-relative path of the folder shown in the list
     */
    function getCurrentFolderPath() {
        const params = new URLSearchParams(location.search);
        const id = params.get('id');
        if (id) {
            // In a preview, `id` is the file and `parent` its folder.
            return (params.get('parent') || id).replace(/\/$/, '');
        }

        // Library root: /sites/x/Shared Documents/Forms/AllItems.aspx
        const formsIndex = location.pathname.indexOf('/Forms/');
        if (formsIndex !== -1) {
            return decodeURIComponent(location.pathname.slice(0, formsIndex));
        }

        // OneDrive root (/my) and other pages: the list from the page context
        const contextScript = [...document.scripts].find(s => s.textContent.includes('_spPageContextInfo'));
        const listUrl = contextScript?.textContent.match(/"listUrl"\s*:\s*"([^"]*)"/)?.[1];
        return listUrl ? JSON.parse(`"${listUrl}"`) : null;
    }

    /**
     * @param {string} serverRelativePath
     * @returns {Promise<{name: string, url?: string, error?: string}>}
     */
    async function getDownloadUrl(serverRelativePath) {
        const name = serverRelativePath.split('/').pop();
        const absoluteUrl = location.origin + encodeURI(serverRelativePath);
        const shareId = 'u!' + base64Url(absoluteUrl);

        const response = await fetch(`/_api/v2.0/shares/${shareId}/driveItem`, {
            credentials: 'include',
            headers: { accept: 'application/json' },
        });
        const json = await response.json().catch(() => null);

        if (!response.ok) {
            return { name, error: json?.error?.message || `HTTP ${response.status}` };
        }
        if (json.folder) {
            return { name, error: 'is a folder' };
        }
        const url = json['@content.downloadUrl'];
        return url ? { name, url } : { name, error: 'no download URL returned' };
    }

    function base64Url(text) {
        const bytes = new TextEncoder().encode(text);
        let binary = '';
        bytes.forEach(b => binary += String.fromCharCode(b));
        return btoa(binary).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
    }

    function shellQuote(text) {
        return `'${text.replace(/'/g, `'\\''`)}'`;
    }

    function showToast(text, isError = false) {
        toast.textContent = text;
        toast.style.background = isError ? '#a4262c' : '#242424';
        toast.style.display = 'block';
        clearTimeout(toastTimeoutId);
        toastTimeoutId = setTimeout(() => toast.style.display = 'none', isError ? 6000 : 3000);
    }
}
