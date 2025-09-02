const dotenv = require('dotenv');
const path = require('path');
const fs = require('fs');

class Config {
    constructor() {
        // .env Datei laden
        const envPath = path.join(process.cwd(), '.env');
        if (fs.existsSync(envPath)) {
            dotenv.config({ path: envPath });
        } else {
            console.warn('⚠️  .env Datei nicht gefunden. Erstellen Sie eine .env Datei basierend auf .env.example');
            process.exit(1);
        }

        this.validateConfig();
    }

    validateConfig() {
        const required = [
            'WEBDAV_URL',
            'FTPS_HOST',
            'FTPS_USERNAME',
            'FTPS_PASSWORD'
        ];

        const missing = required.filter(key => !process.env[key]);
        if (missing.length > 0) {
            console.error(`❌ Fehlende Konfiguration: ${missing.join(', ')}`);
            console.error('Bitte überprüfen Sie Ihre .env Datei.');
            process.exit(1);
        }

        // WebDAV URL muss gültig sein
        if (!process.env.WEBDAV_URL.startsWith('http')) {
            console.error('❌ WEBDAV_URL muss mit http:// oder https:// beginnen');
            process.exit(1);
        }
    }

    get webdav() {
        return {
            url: process.env.WEBDAV_URL,
            username: process.env.WEBDAV_USERNAME,
            password: process.env.WEBDAV_PASSWORD
        };
    }

    get ftps() {
        return {
            host: process.env.FTPS_HOST,
            port: parseInt(process.env.FTPS_PORT) || 23,
            username: process.env.FTPS_USERNAME,
            password: process.env.FTPS_PASSWORD,
            targetDir: process.env.FTPS_TARGET_DIR || '/webdav-sync',
            secure: true,
            secureOptions: {
                rejectUnauthorized: false
            }
        };
    }

    get sync() {
        return {
            interval: process.env.SYNC_INTERVAL || '*/15 * * * *',
            tempDir: process.env.TEMP_DIR || 'temp',
            maxConcurrentTransfers: parseInt(process.env.MAX_CONCURRENT_TRANSFERS) || 5,
            deleteOrphanedFiles: process.env.DELETE_ORPHANED_FILES === 'true',
            syncFolders: this._parseSyncFolders(process.env.SYNC_FOLDERS)
        };
    }

    _parseSyncFolders(syncFoldersString) {
        if (!syncFoldersString) {
            // Fallback: Alle Ordner synchronisieren wenn nicht konfiguriert
            return null;
        }
        
        return syncFoldersString
            .split(',')
            .map(folder => folder.trim())
            .filter(folder => folder.length > 0)
            .map(folder => folder.endsWith('/') ? folder : folder + '/'); // Ensure trailing slash
    }

    get logging() {
        return {
            level: process.env.LOG_LEVEL || 'info',
            file: process.env.LOG_FILE || 'logs/webdav-sync.log'
        };
    }
}

module.exports = new Config();
