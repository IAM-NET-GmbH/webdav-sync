const ftp = require('basic-ftp');
const path = require('path');
const fs = require('fs-extra');
const logger = require('./logger');
const config = require('./config');

class FTPSClient {
    constructor() {
        this.client = new ftp.Client();
        this.client.ftp.verbose = false; // Reduziere Logging-Spam
        this.isConnected = false;
        
        // Event-Handler für besseres Logging
        this.client.ftp.log = (message) => {
            if (config.logging.level === 'debug') {
                logger.debug(`FTPS: ${message}`);
            }
        };
        
        logger.info('FTPS Client initialisiert', { host: config.ftps.host });
    }

    /**
     * Verbindung zum FTPS Server herstellen
     */
    async connect() {
        try {
            if (this.isConnected) {
                return true;
            }

            logger.progress('Verbinde mit FTPS Server...');
            
            await this.client.access({
                host: config.ftps.host,
                port: config.ftps.port,
                user: config.ftps.username,
                password: config.ftps.password,
                secure: true,
                secureOptions: {
                    rejectUnauthorized: false // Für selbstsignierte Zertifikate
                }
            });

            this.isConnected = true;
            logger.success('FTPS Verbindung hergestellt');
            return true;
            
        } catch (error) {
            this.isConnected = false;
            logger.failure('FTPS Verbindung fehlgeschlagen', { 
                error: error.message,
                host: config.ftps.host,
                port: config.ftps.port
            });
            throw error;
        }
    }

    /**
     * Verbindung trennen
     */
    async disconnect() {
        try {
            if (this.isConnected) {
                await this.client.close();
                this.isConnected = false;
                logger.info('FTPS Verbindung getrennt');
            }
        } catch (error) {
            logger.warning('Fehler beim Trennen der FTPS Verbindung', { error: error.message });
        }
    }

    /**
     * Testet die FTPS Verbindung
     */
    async testConnection() {
        try {
            await this.connect();
            await this.client.list(config.ftps.targetDir);
            logger.success('FTPS Verbindung erfolgreich getestet');
            return true;
        } catch (error) {
            logger.failure('FTPS Verbindungstest fehlgeschlagen', { error: error.message });
            return false;
        } finally {
            await this.disconnect();
        }
    }

    /**
     * Stellt sicher, dass ein Verzeichnis auf dem FTPS Server existiert
     * @param {string} dirPath - Pfad zum Verzeichnis
     */
    async ensureDir(dirPath) {
        try {
            if (!dirPath || dirPath === '.' || dirPath === '/') {
                return; // Root-Verzeichnis oder ungültiger Pfad
            }

            const fullPath = path.posix.join(config.ftps.targetDir, dirPath);
            
            // Prüfe erst, ob Verzeichnis bereits existiert
            try {
                const items = await this.client.list(fullPath);
                logger.debug(`📁 Verzeichnis existiert bereits: ${dirPath}`);
                return; // Verzeichnis existiert bereits
            } catch (listError) {
                // Verzeichnis existiert nicht, erstelle es
                logger.debug(`📁 Erstelle Verzeichnis: ${dirPath}`);
            }

            await this.client.ensureDir(fullPath);
            logger.debug(`📁 ✅ Verzeichnis erfolgreich erstellt: ${dirPath}`);
            
        } catch (error) {
            // Ignoriere Fehler wenn Verzeichnis bereits existiert
            if (error.message.includes('exists') || 
                error.message.includes('File exists') ||
                error.message.includes('550')) {
                logger.debug(`📁 Verzeichnis existiert bereits (ignoriert): ${dirPath}`);
                return;
            }
            
            logger.debug(`📁 ⚠️  Verzeichnis konnte nicht erstellt werden: ${dirPath}`, { 
                error: error.message 
            });
            // Nicht als kritischer Fehler behandeln - Upload kann trotzdem funktionieren
        }
    }

    /**
     * Lädt eine Datei auf den FTPS Server hoch (verwendet bestehende Verbindung)
     * @param {Buffer} fileBuffer - Datei-Inhalt als Buffer
     * @param {string} remotePath - Zielpfad auf dem Server
     */
    async uploadFile(fileBuffer, remotePath) {
        try {
            if (!this.isConnected) {
                throw new Error('FTPS Client ist nicht verbunden. Verbindung muss vor Upload hergestellt werden.');
            }

            const fullRemotePath = path.posix.join(config.ftps.targetDir, remotePath);
            
            logger.debug(`Lade Datei hoch: ${remotePath} → ${fullRemotePath}`);
            
            // Temporäre lokale Datei erstellen
            const tempDir = config.sync.tempDir;
            await fs.ensureDir(tempDir);
            const tempFileName = `upload_${Date.now()}_${Math.random().toString(36).substr(2, 9)}_${path.basename(remotePath)}`;
            const tempFilePath = path.join(tempDir, tempFileName);
            
            await fs.writeFile(tempFilePath, fileBuffer);
            
            try {
                // Upload mit besserer Fehlerbehandlung
                await this.client.uploadFrom(tempFilePath, fullRemotePath);
                logger.debug(`Datei erfolgreich hochgeladen: ${remotePath} (${fileBuffer.length} bytes)`);
                
            } catch (uploadError) {
                // Detaillierte Fehlerinfo bei Upload-Problemen
                logger.warning(`Upload-Fehler für ${remotePath}`, {
                    error: uploadError.message,
                    tempFile: tempFilePath,
                    remotePath: fullRemotePath,
                    fileSize: fileBuffer.length
                });
                throw uploadError;
            } finally {
                // Temporäre Datei löschen (auch bei Fehlern)
                try {
                    await fs.remove(tempFilePath);
                } catch (cleanupError) {
                    logger.debug(`Konnte temporäre Datei nicht löschen: ${tempFilePath}`, {
                        error: cleanupError.message
                    });
                }
            }
            
        } catch (error) {
            logger.failure(`Fehler beim Hochladen der Datei: ${remotePath}`, { 
                error: error.message,
                connected: this.isConnected
            });
            throw error;
        }
    }

    /**
     * Löscht eine Datei auf dem FTPS Server
     * @param {string} remotePath - Pfad zur zu löschenden Datei
     */
    async deleteFile(remotePath) {
        try {
            if (!this.isConnected) {
                await this.connect();
            }

            const fullRemotePath = path.posix.join(config.ftps.targetDir, remotePath);
            await this.client.remove(fullRemotePath);
            logger.info(`Datei gelöscht: ${remotePath}`);
            
        } catch (error) {
            logger.warning(`Datei konnte nicht gelöscht werden: ${remotePath}`, { 
                error: error.message 
            });
        }
    }

    /**
     * Holt alle Dateien vom FTPS Server (für Vergleichszwecke)
     * @param {string} remotePath - Pfad auf dem Server
     * @returns {Promise<Array>} Array von Datei-Informationen
     */
    async listFiles(remotePath = '') {
        try {
            if (!this.isConnected) {
                await this.connect();
            }

            const fullPath = path.posix.join(config.ftps.targetDir, remotePath);
            const files = [];
            
            await this._listFilesRecursive(fullPath, config.ftps.targetDir, files);
            
            return files;
            
        } catch (error) {
            logger.warning(`Fehler beim Auflisten der FTPS Dateien: ${remotePath}`, { 
                error: error.message 
            });
            return [];
        }
    }

    /**
     * Rekursive Hilfsfunktion zum Auflisten aller Dateien
     */
    async _listFilesRecursive(currentPath, basePath, files) {
        try {
            const items = await this.client.list(currentPath);
            
            for (const item of items) {
                if (item.type === 1) { // Datei
                    const relativePath = path.posix.relative(basePath, path.posix.join(currentPath, item.name));
                    files.push({
                        name: item.name,
                        path: relativePath,
                        size: item.size,
                        modifiedAt: item.modifiedAt
                    });
                } else if (item.type === 2 && item.name !== '.' && item.name !== '..') { // Verzeichnis
                    const subdirPath = path.posix.join(currentPath, item.name);
                    await this._listFilesRecursive(subdirPath, basePath, files);
                }
            }
        } catch (error) {
            logger.debug(`Verzeichnis konnte nicht gelesen werden: ${currentPath}`, { 
                error: error.message 
            });
        }
    }

    /**
     * Bereinigt leere Verzeichnisse
     * @param {string} remotePath - Pfad zum Verzeichnis
     */
    async cleanupEmptyDirs(remotePath = '') {
        try {
            if (!this.isConnected) {
                await this.connect();
            }

            const fullPath = path.posix.join(config.ftps.targetDir, remotePath);
            await this._cleanupEmptyDirsRecursive(fullPath);
            
        } catch (error) {
            logger.debug('Fehler beim Bereinigen leerer Verzeichnisse', { error: error.message });
        }
    }

    async _cleanupEmptyDirsRecursive(dirPath) {
        try {
            const items = await this.client.list(dirPath);
            const subdirs = items.filter(item => 
                item.type === 2 && item.name !== '.' && item.name !== '..'
            );
            
            // Zuerst rekursiv in Unterverzeichnissen bereinigen
            for (const subdir of subdirs) {
                const subdirPath = path.posix.join(dirPath, subdir.name);
                await this._cleanupEmptyDirsRecursive(subdirPath);
            }
            
            // Prüfen ob Verzeichnis jetzt leer ist und löschen
            const updatedItems = await this.client.list(dirPath);
            const hasContent = updatedItems.some(item => 
                item.name !== '.' && item.name !== '..'
            );
            
            if (!hasContent && dirPath !== config.ftps.targetDir) {
                await this.client.removeDir(dirPath);
                logger.info(`Leeres Verzeichnis gelöscht: ${dirPath}`);
            }
            
        } catch (error) {
            // Ignoriere Fehler beim Bereinigen
            logger.debug(`Verzeichnis konnte nicht bereinigt werden: ${dirPath}`);
        }
    }
}

module.exports = FTPSClient;
