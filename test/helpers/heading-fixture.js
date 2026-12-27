'use strict';
const express = require('express');
const path = require('node:path');
const serve = require('openvibe-shared/serve');
const { homePage } = require('../../server/render/pages');
const { galleryPage, newPage } = require('../../server/spaces/render');
const templates = require('../../server/spaces/templates').list();

async function start() {
    const app = express();
    app.use('/shared', serve.handler());
    app.use(express.static(path.join(__dirname, '../../public')));
    const pages = {
        '/': () => homePage(),
        '/spaces': () => galleryPage({ viewer: null, spaces: [], templates, q: '', sort: 'new', csrf: '' }),
        '/spaces/new': () => newPage({ viewer: null, templates, csrf: '', aiOn: false, buildsLeft: 0,
            pick: { ...templates[0], name: 'A shared guestbook for everyone in our community' } }),
    };
    for (const [route, render] of Object.entries(pages)) app.get(route, (req, res) => res.type('html').send(
        render().replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, tag => /src="[^"]*theme-loader/.test(tag) ? tag : '')));
    const server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    return { url: 'http://127.0.0.1:' + server.address().port, close: () => new Promise(resolve => server.close(resolve)) };
}

module.exports = { start };
