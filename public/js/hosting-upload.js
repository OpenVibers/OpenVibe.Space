/* Space deploy form: shared pickers, with the native folder FileList kept for relative paths. */
(function () {
    'use strict';
    var form = document.querySelector('form.hd-form[enctype="multipart/form-data"]');
    var source = form && form.querySelector('.hd-sources');
    var error = form && form.querySelector('[data-deploy-error]');
    var progressRoot = form && form.querySelector('[data-deploy-progress]');
    if (!form || !source || !error || !progressRoot || !window.OVUpload || !window.DataTransfer) return;
    var limits = { files: Number(source.dataset.maxFiles), file: Number(source.dataset.maxFileBytes), upload: Number(source.dataset.maxUploadBytes) };
    var inputs = { folder: form.querySelector('[data-deploy-folder]'), archive: form.querySelector('[data-deploy-archive]') };
    var roots = { folder: form.querySelector('[data-folder-picker]'), archive: form.querySelector('[data-archive-picker]') };
    var pickers = {};
    var selected = { folder: [], archive: [] };
    var sending = false;
    var meter = OVUpload.progress(progressRoot, { onRetry: send });
    function fail(message) { error.textContent = message; error.hidden = false; }
    function empty(name) {
        selected[name] = [];
        inputs[name].value = '';
        if (pickers[name]) {
            pickers[name].rows.querySelectorAll('.ov-upload__row').forEach(function (row) { row.dispatchEvent(new Event('remove')); });
            pickers[name].rows.replaceChildren();
        }
    }
    function validate(name, files) {
        if (!files.length) return 'Choose a folder or a .tar, .tgz or .tar.gz archive.';
        if (name === 'folder' && files.some(function (file) { return !file.webkitRelativePath || !file.webkitRelativePath.includes('/'); })) return 'Choose a folder with the folder button so file paths are kept.';
        if (name === 'archive' && (files.length !== 1 || !/\.(tar|tgz|tar\.gz)$/i.test(files[0].name))) return 'Choose one .tar, .tgz or .tar.gz archive.';
        if (name === 'folder' && files.length > limits.files) return 'This project allows at most ' + limits.files + ' files in one deploy.';
        if (name === 'folder' && files.some(function (file) { return file.size > limits.file; })) return 'A file is larger than this project’s per-file limit of ' + OVUpload.size(limits.file) + '.';
        // In pieces (Shared's ov-transfer) a deploy is not one request, so only the project's storage bounds it (Space says).
        if (!window.OVTransfer && files.reduce(function (total, file) { return total + file.size; }, 0) > limits.upload) return 'This upload is larger than ' + OVUpload.size(limits.upload) + '.';
        return '';
    }
    function accept(name, fileList) {
        var files = Array.from(fileList || []);
        var problem = validate(name, files);
        if (problem) { fail(problem); return false; }
        var other = name === 'folder' ? 'archive' : 'folder';
        empty(other); empty(name);
        selected[name] = files;
        inputs[name].files = fileList;
        error.hidden = true;
        meter.update({ state: 'waiting', done: 0, total: files.reduce(function (sum, file) { return sum + file.size; }, 0) });
        return true;
    }
    Object.keys(inputs).forEach(function (name) {
        var input = inputs[name];
        var root = roots[name];
        var picker = OVUpload.picker(root, {
            label: name === 'folder' ? 'Choose a folder' : 'Choose an archive',
            accept: name === 'archive' ? input.accept : '', multiple: name === 'folder',
            onRemove: function (file) {
                selected[name] = selected[name].filter(function (item) { return item !== file; });
                var transfer = new DataTransfer();
                selected[name].forEach(function (item) { transfer.items.add(item); });
                input.files = transfer.files;
                if (!selected[name].length) meter.update({ state: 'waiting', done: 0, total: 0 });
            }
        });
        pickers[name] = picker;
        picker.input.setAttribute('aria-describedby', 'deploy-limit');
        if (name === 'folder') picker.input.setAttribute('webkitdirectory', '');
        picker.input.addEventListener('change', function (event) {
            if (!accept(name, picker.input.files)) { event.stopImmediatePropagation(); picker.input.value = ''; }
        }, true);
        root.addEventListener('drop', function (event) {
            if (!event.dataTransfer || !accept(name, event.dataTransfer.files)) {
                event.preventDefault(); event.stopImmediatePropagation();
            }
        }, true);
        input.hidden = true;
    });

    /**
     * 12-12: a folder, or an archive past ~90 MB, goes in pieces through Shared's ov-transfer (Cloudflare refuses a request
     * over 100 MB): the file list first, then only the files Space does not have yet (a redeploy sends only what changed),
     * every request at most 64 MiB, retried on its own, with speed and time left; a reload resumes it. Hidden files Space
     * would refuse (.DS_Store, .git/…) are left out and named. Without ov-transfer the form posts as before.
     */
    var PIECES_OVER = 90 * 1024 * 1024;
    function hidden(path) { return path.split('/').some(function (seg, i) { return seg.charAt(0) === '.' && !(i === 0 && seg === '.well-known'); }); }
    async function sendPieces(name, files, button) {
        var csrf = form.querySelector('input[name="csrf"]');
        var mode = form.querySelector('input[name="mode"]:checked');
        var rootEl = form.querySelector('input[name="root"]');
        meter.update({ state: 'processing', done: 0, total: 0, message: name === 'archive' ? 'Opening the archive' : 'Getting the files ready' });
        var list = name === 'archive' ? await OVTransfer.untar(files[0])
            : files.map(function (f) { var p = f.webkitRelativePath || f.name; var i = p.indexOf('/'); return { path: i > 0 ? p.slice(i + 1) : p, blob: f }; });
        var root = rootEl ? rootEl.value.trim().replace(/^\/+|\/+$/g, '') : '';
        if (root) list = list.filter(function (f) { return f.path.indexOf(root + '/') === 0; }).map(function (f) { return { path: f.path.slice(root.length + 1), blob: f.blob }; });
        var left = list.filter(function (f) { return hidden(f.path); });
        list = list.filter(function (f) { return !hidden(f.path); });
        if (!list.length) throw new Error(root ? 'Nothing is inside ' + root + '/.' : 'There are no files to deploy.');
        var note = left.length ? 'Left out ' + left.length + ' hidden file' + (left.length === 1 ? '' : 's') + ' Space does not publish (' + left.slice(0, 3).map(function (f) { return f.path; }).join(', ') + (left.length > 3 ? ', …' : '') + '). ' : '';
        var headers = { 'X-OV-CSRF': csrf ? csrf.value : '' };
        var redirect = function (id) { return '/deploys/' + id; };
        var modeValue = mode ? mode.value : 'activate';
        var adapter = OVTransfer.pieces({ begin: form.action, base: '/uploads', headers: headers, body: { mode: modeValue }, redirect: redirect });
        // Retry after a publish that landed (the answer lost on the way) opens that deploy; it never deploys the files again.
        // Only the same files in the same mode: a preview's receipt never answers an activate, nor an edit the old files.
        if (window.OVDeployReceipt) adapter = OVDeployReceipt.reuseDone(adapter, { base: '/uploads', headers: headers, redirect: redirect, mode: modeValue });
        var job = OVTransfer.send(list, {
            adapter: adapter,
            resumeKey: form.action,
            onProgress: function (p) {
                var msg = { hashing: 'Checking your files', checking: 'Asking Space what it already has', publishing: 'Publishing' }[p.phase];
                if (p.phase === 'sending') meter.update({ state: p.state === 'paused' ? 'paused' : 'sending', done: p.done, total: p.total });
                else if (p.phase === 'processing' || p.phase === 'publishing') meter.update({ state: 'processing', done: p.total, total: p.total, message: note + 'Publishing' });
                else if (msg) meter.update({ state: 'processing', done: 0, total: 0, message: note + (p.message || msg) });
            },
        });
        var r = await job.done;
        meter.update({ state: 'done', message: note + (r && r.deploy_id ? 'Deployed.' : 'Nothing new to send: deployed.') });
        window.location.assign((r && r.redirect) || (r && r.deploy_id ? '/deploys/' + r.deploy_id : form.action.replace(/\/deploys$/, '')));
    }

    function send() {
        if (sending) return;
        var files = selected.folder.length ? selected.folder : selected.archive;
        var name = selected.folder.length ? 'folder' : 'archive';
        if (window.OVTransfer && (name === 'folder' || files[0].size > PIECES_OVER)) {
            var problem0 = validate(name, files);
            if (problem0) return fail(problem0);
            sending = true; error.hidden = true;
            var button0 = form.querySelector('[type="submit"]');
            button0.disabled = true;
            form.querySelectorAll('.ov-upload__remove').forEach(function (remove) { remove.disabled = true; });
            sendPieces(name, files, button0).catch(function (err) {
                sending = false; button0.disabled = false;
                form.querySelectorAll('.ov-upload__remove').forEach(function (remove) { remove.disabled = false; });
                meter.update({ state: 'failed', message: (err && err.message) || 'The deploy could not be sent. Try again: what arrived is kept.' });
            });
            return;
        }
        var problem = validate(name, files);
        if (problem) return fail(problem);
        sending = true; error.hidden = true;
        var button = form.querySelector('[type="submit"]');
        button.disabled = true;
        form.querySelectorAll('.ov-upload__remove').forEach(function (remove) { remove.disabled = true; });
        var total = files.reduce(function (sum, file) { return sum + file.size; }, 0);
        var xhr = new XMLHttpRequest();
        xhr.open('POST', form.action);
        xhr.upload.onprogress = function (event) { if (event.lengthComputable) meter.update({ state: 'sending', done: event.loaded, total: event.total }); };
        xhr.upload.onload = function () { meter.update({ state: 'processing', done: total, total: total, message: 'Checking the deploy' }); };
        function retry(message) {
            sending = false; button.disabled = false;
            form.querySelectorAll('.ov-upload__remove').forEach(function (remove) { remove.disabled = false; });
            meter.update({ state: 'failed', message: message });
        }
        xhr.onerror = function () { retry('The connection stopped. Try again.'); };
        xhr.onload = function () {
            if (xhr.status >= 200 && xhr.status < 400 && xhr.responseURL && xhr.responseURL !== form.action) {
                meter.update({ state: 'done', done: total, total: total });
                window.location.assign(xhr.responseURL); return;
            }
            var page = new DOMParser().parseFromString(xhr.responseText || '', 'text/html');
            retry(page.querySelector('.hd-flash, .hd-error, h1')?.textContent || 'The deploy could not be uploaded. Try again.');
        };
        meter.update({ state: 'sending', done: 0, total: total });
        xhr.send(new FormData(form));
    }
    form.addEventListener('submit', function (event) { event.preventDefault(); send(); });
})();
