const axios = require('axios');
const crypto = require('crypto');
const path = require('path');
const logger = require('./logger');
const config = require('./config');

class WebDAVClient {
    constructor() {
        // Axios-Konfiguration für WebDAV
        this.axiosConfig = {
            baseURL: config.webdav.url.replace(/\/$/, ''), // Entferne trailing slash
            timeout: 60000, // Erhöhte Timeout auf 60 Sekunden
            maxContentLength: 1024 * 1024 * 1024 * 12, // 12GB max download size für große Dateien (Docker Images etc.)
            maxBodyLength: 1024 * 1024 * 1024 * 12,
            headers: {
                'User-Agent': 'WebDAV-Sync/1.0.0',
                'Accept': '*/*'
            },
            validateStatus: function (status) {
                return status >= 200 && status < 500; // Akzeptiere auch 4xx Status Codes für bessere Fehlerdiagnose
            }
        };

        // Authentifizierung nur hinzufügen wenn Benutzerdaten vorhanden sind
        if (config.webdav.username && config.webdav.password) {
            this.axiosConfig.auth = {
                username: config.webdav.username,
                password: config.webdav.password
            };
            logger.info('WebDAV Client initialisiert mit Authentifizierung', { 
                url: config.webdav.url,
                username: config.webdav.username 
            });
        } else {
            logger.info('WebDAV Client initialisiert ohne Authentifizierung', { 
                url: config.webdav.url 
            });
        }

        this.client = axios.create(this.axiosConfig);
        this.fileCache = new Map(); // Cache für Datei-Hashes
    }

    /**
     * Testet die Verbindung zum WebDAV Server
     */
    async testConnection() {
        logger.debug(`Teste WebDAV-Verbindung zu: ${config.webdav.url}`);
        logger.debug('Verwende axios config:', { 
            baseURL: this.axiosConfig.baseURL,
            timeout: this.axiosConfig.timeout,
            headers: this.axiosConfig.headers
        });

        try {
            // Erst mit einfachem GET testen
            logger.debug('Sende GET-Request zu /...');
            const getResponse = await this.client.get('/');
            
            logger.debug('GET-Response erhalten:', { 
                status: getResponse.status,
                statusText: getResponse.statusText,
                headers: Object.keys(getResponse.headers),
                dataLength: getResponse.data ? getResponse.data.length : 0
            });

            if (getResponse.status >= 200 && getResponse.status < 300) {
                logger.success('WebDAV Verbindung mit GET erfolgreich');
                
                // Teste auch PROPFIND wenn GET funktioniert
                try {
                    logger.debug('Teste zusätzlich PROPFIND...');
                    const propfindResponse = await this.client.request({
                        method: 'PROPFIND',
                        url: '/',
                        headers: {
                            'Depth': '0',
                            'Content-Type': 'application/xml; charset=utf-8'
                        },
                        data: '<?xml version="1.0" encoding="utf-8"?>\n<D:propfind xmlns:D="DAV:"><D:prop></D:prop></D:propfind>'
                    });
                    
                    if (propfindResponse.status === 207) {
                        logger.debug('PROPFIND erfolgreich - WebDAV vollständig funktional');
                        this.usePropfind = true;
                    } else {
                        logger.debug(`PROPFIND Status ${propfindResponse.status} - verwende nur GET-basierte Methoden`);
                        this.usePropfind = false;
                    }
                } catch (propfindError) {
                    logger.debug('PROPFIND fehlgeschlagen, verwende nur GET-basierte Methoden', { 
                        error: propfindError.message 
                    });
                    this.usePropfind = false;
                }
                
                return true;
            } else {
                throw new Error(`GET-Request fehlgeschlagen mit Status ${getResponse.status}: ${getResponse.statusText}`);
            }
        } catch (error) {
            logger.failure('WebDAV Verbindung fehlgeschlagen', { 
                error: error.message,
                code: error.code,
                url: config.webdav.url,
                status: error.response?.status,
                statusText: error.response?.statusText,
                responseHeaders: error.response?.headers,
                timeout: this.axiosConfig.timeout
            });
            return false;
        }
    }

    /**
     * Holt alle Dateien rekursiv vom WebDAV Server
     * @param {string} remotePath - Pfad auf dem WebDAV Server
     * @returns {Promise<Array>} Array von Datei-Objekten
     */
    async getAllFiles(remotePath = '/') {
        try {
            const files = [];
            await this._getFilesRecursive(remotePath, files);
            
            logger.info(`${files.length} Dateien vom WebDAV Server gefunden`);
            return files;
        } catch (error) {
            logger.failure('Fehler beim Abrufen der WebDAV Dateien', { 
                error: error.message,
                path: remotePath 
            });
            throw error;
        }
    }

    /**
     * Rekursive Hilfsfunktion zum Sammeln aller Dateien
     */
    async _getFilesRecursive(dirPath, files) {
        try {
            const contents = await this._listDirectory(dirPath);
            
            for (const item of contents) {
                if (item.type === 'file') {
                    const fileInfo = {
                        filename: item.filename,
                        basename: path.basename(item.filename),
                        size: item.size,
                        lastmod: item.lastmod,
                        etag: item.etag,
                        relativePath: item.filename.replace(/^\//, ''), // Ohne führenden Slash
                        fullPath: item.filename
                    };
                    
                    files.push(fileInfo);
                } else if (item.type === 'directory' && item.filename !== dirPath) {
                    // Rekursiv in Unterverzeichnisse
                    await this._getFilesRecursive(item.filename, files);
                }
            }
        } catch (error) {
            logger.warning(`Verzeichnis konnte nicht gelesen werden: ${dirPath}`, { 
                error: error.message 
            });
        }
    }

    /**
     * Listet Inhalte eines Verzeichnisses auf
     */
    async _listDirectory(dirPath) {
        logger.debug(`Versuche Verzeichnisinhalt aufzulisten: ${dirPath}`);

        // Falls PROPFIND explizit deaktiviert ist, versuche HTML-Parsing
        if (this.usePropfind === false) {
            logger.debug('PROPFIND deaktiviert, versuche HTML-Parsing...');
            return await this._listDirectoryHtml(dirPath);
        }

        // Zuerst PROPFIND versuchen
        const propfindXml = `<?xml version="1.0" encoding="utf-8"?>
<D:propfind xmlns:D="DAV:">
    <D:prop>
        <D:displayname/>
        <D:resourcetype/>
        <D:getcontentlength/>
        <D:getlastmodified/>
        <D:getetag/>
    </D:prop>
</D:propfind>`;

        try {
            logger.debug(`Sende PROPFIND Request für ${dirPath}...`);
            
            const response = await this.client.request({
                method: 'PROPFIND',
                url: dirPath,
                headers: {
                    'Depth': '1',
                    'Content-Type': 'application/xml; charset=utf-8',
                    'User-Agent': 'WebDAV-Sync/1.0.0'
                },
                data: propfindXml,
                timeout: 15000
            });

            logger.debug(`PROPFIND Response empfangen:`, {
                status: response.status,
                statusText: response.statusText,
                contentType: response.headers['content-type'],
                dataLength: response.data ? response.data.length : 0
            });

            if (response.data) {
                logger.debug(`PROPFIND Response Inhalt (erste 500 Zeichen):`, 
                    response.data.substring(0, 500)
                );
            }

            if (response.status === 207) {
                const results = this._parseWebDAVResponse(response.data, dirPath);
                logger.debug(`PROPFIND ergab ${results.length} Einträge`);
                
                if (results.length > 0) {
                    return results;
                } else {
                    logger.warning('PROPFIND ergab 0 Ergebnisse, versuche HTML-Fallback...');
                    return await this._listDirectoryHtml(dirPath);
                }
            } else {
                throw new Error(`PROPFIND fehlgeschlagen mit Status ${response.status}: ${response.statusText}`);
            }

        } catch (error) {
            logger.warning(`PROPFIND für ${dirPath} fehlgeschlagen, versuche HTML-Parsing`, { 
                error: error.message,
                status: error.response?.status 
            });
            
            // Fallback zu HTML-Parsing
            return await this._listDirectoryHtml(dirPath);
        }
    }

    /**
     * Alternative Methode: Parst HTML-Verzeichnislisten
     */
    async _listDirectoryHtml(dirPath) {
        try {
            logger.debug(`Versuche HTML-Parsing für ${dirPath}...`);
            
            const response = await this.client.get(dirPath);
            
            logger.debug(`HTML Response erhalten:`, {
                status: response.status,
                contentType: response.headers['content-type'],
                dataLength: response.data ? response.data.length : 0
            });

            if (response.status === 200 && response.data) {
                logger.debug(`HTML Response Inhalt (erste 500 Zeichen):`, 
                    response.data.substring(0, 500)
                );
                
                const results = this._parseHtmlDirectory(response.data, dirPath);
                logger.debug(`HTML-Parsing ergab ${results.length} Einträge`);
                return results;
            } else {
                throw new Error(`GET Request fehlgeschlagen: ${response.status}`);
            }
        } catch (error) {
            logger.failure(`HTML-Parsing für ${dirPath} fehlgeschlagen`, { 
                error: error.message 
            });
            return [];
        }
    }

    /**
     * Parst HTML-Verzeichnislisten (Fallback für Server ohne PROPFIND)
     */
    _parseHtmlDirectory(htmlData, basePath) {
        const results = [];
        
        try {
            // Suche nach Verzeichnis-Links in HTML
            // Typische Patterns: <a href="dirname/">dirname/</a> oder <a href="filename.ext">filename.ext</a>
            const linkRegex = /<a\s+[^>]*href=["']([^"']+)["'][^>]*>([^<]+)<\/a>/gi;
            let match;
            
            while ((match = linkRegex.exec(htmlData)) !== null) {
                const href = match[1];
                const text = match[2].trim();
                
                // Überspringe Navigation-Links
                if (href === '../' || href === '.' || href === '/' || 
                    text === 'Parent Directory' || text === '..') {
                    continue;
                }
                
                // Bestimme ob es ein Verzeichnis oder eine Datei ist
                const isDirectory = href.endsWith('/');
                const cleanHref = href.startsWith('/') ? href : (basePath + href).replace(/\/+/g, '/');
                
                const item = {
                    filename: cleanHref,
                    type: isDirectory ? 'directory' : 'file',
                    size: 0, // Größe nicht aus HTML verfügbar
                    lastmod: new Date(), // Aktuelles Datum als Fallback
                    etag: null
                };
                
                logger.debug(`HTML-Eintrag gefunden:`, {
                    href: href,
                    text: text,
                    filename: item.filename,
                    type: item.type
                });
                
                results.push(item);
            }
        } catch (parseError) {
            logger.warning('Fehler beim Parsen der HTML-Verzeichnisliste', { 
                error: parseError.message 
            });
        }
        
        return results;
    }

    /**
     * Parst WebDAV PROPFIND Response
     */
    _parseWebDAVResponse(xmlData, basePath) {
        const results = [];
        
        // Einfacher XML-Parser für WebDAV Response
        const responseMatches = xmlData.match(/<d:response[^>]*>(.*?)<\/d:response>/gs);
        
        if (!responseMatches) return results;

        for (const responseXml of responseMatches) {
            try {
                const hrefMatch = responseXml.match(/<d:href[^>]*>(.*?)<\/d:href>/s);
                const resourceTypeMatch = responseXml.match(/<d:resourcetype[^>]*>(.*?)<\/d:resourcetype>/s);
                const contentLengthMatch = responseXml.match(/<d:getcontentlength[^>]*>(\d+)<\/d:getcontentlength>/s);
                const lastModifiedMatch = responseXml.match(/<d:getlastmodified[^>]*>(.*?)<\/d:getlastmodified>/s);
                const etagMatch = responseXml.match(/<d:getetag[^>]*>"?(.*?)"?<\/d:getetag>/s);

                if (!hrefMatch) continue;

                const href = decodeURIComponent(hrefMatch[1].trim());
                const isCollection = resourceTypeMatch && resourceTypeMatch[1].includes('<d:collection');
                
                // Skip self-reference
                if (href === basePath || href === basePath + '/') continue;

                const item = {
                    filename: href,
                    type: isCollection ? 'directory' : 'file',
                    size: contentLengthMatch ? parseInt(contentLengthMatch[1]) : 0,
                    lastmod: lastModifiedMatch ? new Date(lastModifiedMatch[1].trim()) : new Date(),
                    etag: etagMatch ? etagMatch[1].trim() : null
                };

                results.push(item);
            } catch (parseError) {
                logger.debug('Fehler beim Parsen einer WebDAV Response', { error: parseError.message });
            }
        }

        return results;
    }

    /**
     * Lädt eine Datei vom WebDAV Server herunter
     * @param {string} remotePath - Pfad zur Datei auf dem Server
     * @returns {Promise<Buffer>} Datei-Inhalt als Buffer
     */
    async downloadFile(remotePath) {
        try {
            logger.progress(`Lade WebDAV Datei herunter: ${remotePath}`);
            
            const response = await this.client.get(remotePath, {
                responseType: 'arraybuffer'
            });
            
            return Buffer.from(response.data);
        } catch (error) {
            logger.failure(`Fehler beim Herunterladen der Datei: ${remotePath}`, { 
                error: error.message,
                status: error.response?.status
            });
            throw error;
        }
    }

    /**
     * Berechnet einen Hash für eine Datei um Änderungen zu erkennen
     * @param {string} remotePath - Pfad zur Datei
     * @param {Object} fileInfo - Datei-Informationen
     * @returns {string} Hash der Datei
     */
    generateFileHash(remotePath, fileInfo) {
        // Kombiniere verschiedene Eigenschaften für einen eindeutigen Hash
        const hashString = `${remotePath}-${fileInfo.size}-${fileInfo.lastmod.getTime()}-${fileInfo.etag || ''}`;
        return crypto.createHash('md5').update(hashString).digest('hex');
    }

    /**
     * Prüft ob sich eine Datei seit dem letzten Sync geändert hat
     * @param {string} remotePath - Pfad zur Datei
     * @param {Object} fileInfo - Datei-Informationen
     * @returns {boolean} True wenn die Datei geändert wurde
     */
    hasFileChanged(remotePath, fileInfo) {
        const currentHash = this.generateFileHash(remotePath, fileInfo);
        const cachedHash = this.fileCache.get(remotePath);
        
        if (!cachedHash || cachedHash !== currentHash) {
            this.fileCache.set(remotePath, currentHash);
            return true;
        }
        
        return false;
    }

    /**
     * Prüft ob der WebDAV Server erreichbar ist
     */
    async isServerReachable() {
        try {
            await this.client.request({
                method: 'HEAD',
                url: '/',
                timeout: 10000
            });
            return true;
        } catch (error) {
            logger.warning('WebDAV Server nicht erreichbar', { error: error.message });
            return false;
        }
    }
}

module.exports = WebDAVClient;
