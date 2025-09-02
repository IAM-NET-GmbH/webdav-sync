const fs = require('fs-extra');
const path = require('path');
const logger = require('./logger');
const config = require('./config');
const WebDAVClient = require('./webdav-client');
const FTPSClient = require('./ftps-client');

class SyncEngine {
    constructor() {
        this.webdavClient = new WebDAVClient();
        this.ftpsClient = new FTPSClient();
        this.isRunning = false;
        this.stats = {
            totalFiles: 0,
            uploadedFiles: 0,
            deletedFiles: 0,
            skippedFiles: 0,
            errors: 0,
            lastSync: null,
            syncDuration: 0
        };
        
        // Temp-Verzeichnis sicherstellen
        fs.ensureDirSync(config.sync.tempDir);
        
        logger.info('Sync Engine initialisiert');
    }

    /**
     * Hauptsynchronisations-Prozess
     */
    async startSync() {
        if (this.isRunning) {
            logger.warning('Synchronisation läuft bereits, überspringe...');
            return this.stats;
        }

        const syncStart = Date.now();
        this.isRunning = true;
        
        // Stats zurücksetzen
        this.stats = {
            totalFiles: 0,
            uploadedFiles: 0,
            deletedFiles: 0,
            skippedFiles: 0,
            errors: 0,
            lastSync: new Date(),
            syncDuration: 0
        };

        try {
            logger.info('🚀 Starte Synchronisation...');
            
            // 1. Verbindungen testen
            await this.testConnections();
            
            // 2. WebDAV Dateien abrufen
            const webdavFiles = await this.getWebDAVFiles();
            this.stats.totalFiles = webdavFiles.length;
            
            // 3. FTPS Dateien zum Vergleich abrufen
            const ftpsFiles = await this.getFTPSFiles();
            
            // 4. Synchronisations-Plan erstellen
            const syncPlan = this.createSyncPlan(webdavFiles, ftpsFiles);
            
            // 5. Synchronisation durchführen
            await this.executeSyncPlan(syncPlan);
            
            // 6. Verwaiste Dateien löschen (optional)
            if (config.sync.deleteOrphanedFiles) {
                await this.deleteOrphanedFiles(webdavFiles, ftpsFiles);
            }
            
            // 7. Leere Verzeichnisse bereinigen
            await this.cleanupEmptyDirectories();
            
            this.stats.syncDuration = Date.now() - syncStart;
            
            logger.success('✨ Synchronisation abgeschlossen', {
                duration: `${(this.stats.syncDuration / 1000).toFixed(2)}s`,
                uploaded: this.stats.uploadedFiles,
                deleted: this.stats.deletedFiles,
                skipped: this.stats.skippedFiles,
                errors: this.stats.errors
            });
            
            return this.stats;
            
        } catch (error) {
            logger.failure('Synchronisation fehlgeschlagen', { error: error.message });
            this.stats.errors++;
            throw error;
        } finally {
            this.isRunning = false;
            await this.ftpsClient.disconnect();
            
            // Temp-Verzeichnis bereinigen
            await this.cleanupTempFiles();
        }
    }

    /**
     * Testet alle erforderlichen Verbindungen
     */
    async testConnections() {
        logger.progress('Teste Verbindungen...');
        
        const webdavOk = await this.webdavClient.testConnection();
        const ftpsOk = await this.ftpsClient.testConnection();
        
        if (!webdavOk) {
            throw new Error('WebDAV Verbindung fehlgeschlagen');
        }
        
        if (!ftpsOk) {
            throw new Error('FTPS Verbindung fehlgeschlagen');
        }
        
        logger.success('Alle Verbindungen erfolgreich');
    }

    /**
     * Holt alle Dateien vom WebDAV Server
     */
    async getWebDAVFiles() {
        logger.progress('Lade WebDAV Dateiliste...');
        const files = await this.webdavClient.getAllFiles();
        logger.info(`${files.length} Dateien auf WebDAV Server gefunden`);
        return files;
    }

    /**
     * Holt alle Dateien vom FTPS Server
     */
    async getFTPSFiles() {
        logger.progress('Lade FTPS Dateiliste...');
        const files = await this.ftpsClient.listFiles();
        logger.info(`${files.length} Dateien auf FTPS Server gefunden`);
        return files;
    }

    /**
     * Erstellt einen Synchronisations-Plan
     * @param {Array} webdavFiles - Dateien vom WebDAV Server
     * @param {Array} ftpsFiles - Dateien vom FTPS Server
     */
    createSyncPlan(webdavFiles, ftpsFiles) {
        logger.progress('Erstelle Synchronisations-Plan...');
        
        const plan = {
            upload: [],
            skip: [],
            filtered: []
        };
        
        // Erstelle eine Map der FTPS Dateien für schnelleren Lookup
        const ftpsFileMap = new Map();
        ftpsFiles.forEach(file => {
            ftpsFileMap.set(file.path, file);
        });
        
        // Folder-Filter aus Konfiguration
        const syncFolders = config.sync.syncFolders;
        
        if (syncFolders && syncFolders.length > 0) {
            logger.info(`📂 Folder-Filter aktiv: Synchronisiere nur: ${syncFolders.join(', ')}`);
        } else {
            logger.info('📂 Folder-Filter deaktiviert: Synchronisiere alle Ordner');
        }
        
        for (const webdavFile of webdavFiles) {
            // Prüfe Folder-Filter
            if (syncFolders && syncFolders.length > 0) {
                const isAllowed = syncFolders.some(allowedFolder => 
                    webdavFile.relativePath.startsWith(allowedFolder)
                );
                
                if (!isAllowed) {
                    plan.filtered.push(webdavFile);
                    logger.debug(`🚫 Datei gefiltert (nicht in erlaubten Ordnern): ${webdavFile.relativePath}`);
                    continue;
                }
            }
            
            const ftpsFile = ftpsFileMap.get(webdavFile.relativePath);
            
            if (!ftpsFile) {
                // Datei existiert nicht auf FTPS → Upload
                plan.upload.push(webdavFile);
            } else {
                // Prüfe ob Datei geändert wurde
                const webdavModified = webdavFile.lastmod.getTime();
                const ftpsModified = ftpsFile.modifiedAt ? ftpsFile.modifiedAt.getTime() : 0;
                
                if (webdavModified > ftpsModified || webdavFile.size !== ftpsFile.size) {
                    plan.upload.push(webdavFile);
                } else if (this.webdavClient.hasFileChanged(webdavFile.fullPath, webdavFile)) {
                    plan.upload.push(webdavFile);
                } else {
                    plan.skip.push(webdavFile);
                }
            }
        }
        
        logger.info('Synchronisations-Plan erstellt', {
            total: webdavFiles.length,
            upload: plan.upload.length,
            skip: plan.skip.length,
            filtered: plan.filtered.length
        });
        
        if (plan.filtered.length > 0) {
            logger.info(`📂 ${plan.filtered.length} Dateien durch Folder-Filter ausgeschlossen`);
        }
        
        return plan;
    }

    /**
     * Führt den Synchronisations-Plan aus
     * @param {Object} syncPlan - Der Synchronisations-Plan
     */
    async executeSyncPlan(syncPlan) {
        logger.progress(`Führe Synchronisation aus (${syncPlan.upload.length} Uploads)...`);
        
        this.stats.skippedFiles = syncPlan.skip.length;
        
        // FTPS-Verbindung einmalig öffnen für alle Uploads
        try {
            await this.ftpsClient.connect();
            
            // 1. Erstelle alle benötigten Verzeichnisse im Voraus (für ALLE Dateien, auch gefilterte)
            const allFiles = [...syncPlan.upload, ...syncPlan.skip, ...syncPlan.filtered];
            await this.createRequiredDirectories(allFiles);
            
            // 2. Sequenzieller Upload (eine Datei nach der anderen)
            for (let i = 0; i < syncPlan.upload.length; i++) {
                const file = syncPlan.upload[i];
                
                try {
                    logger.progress(`Upload ${i + 1}/${syncPlan.upload.length}: ${file.relativePath}`);
                    await this.uploadFile(file);
                    this.stats.uploadedFiles++;
                    
                    // Kurze Pause zwischen Uploads für Stabilität
                    if (i < syncPlan.upload.length - 1) {
                        await new Promise(resolve => setTimeout(resolve, 200));
                    }
                    
                } catch (uploadError) {
                    this.stats.errors++;
                    logger.failure('Upload-Fehler', { 
                        file: file.relativePath,
                        error: uploadError.message 
                    });
                    
                    // Bei FTPS-Verbindungsfehlern: Verbindung neu herstellen
                    if (uploadError.message.includes('Client is closed') || 
                        uploadError.message.includes('Connection lost')) {
                        
                        logger.warning('FTPS-Verbindung verloren, stelle neu her...');
                        try {
                            await this.ftpsClient.disconnect();
                            await new Promise(resolve => setTimeout(resolve, 1000));
                            await this.ftpsClient.connect();
                        } catch (reconnectError) {
                            logger.failure('Konnte FTPS-Verbindung nicht wiederherstellen', {
                                error: reconnectError.message
                            });
                            throw reconnectError;
                        }
                    }
                }
            }
        } finally {
            // Verbindung am Ende schließen
            await this.ftpsClient.disconnect();
        }
    }

    /**
     * Erstellt alle benötigten Verzeichnisse vor dem Upload
     * @param {Array} filesToUpload - Liste der Dateien die hochgeladen werden sollen
     */
    async createRequiredDirectories(filesToUpload) {
        if (filesToUpload.length === 0) {
            return;
        }

        logger.progress('📁 Erstelle benötigte Verzeichnisstruktur...');

        // Sammle alle eindeutigen Verzeichnispfade
        const directories = new Set();
        
        filesToUpload.forEach(file => {
            const filePath = file.relativePath;
            const pathParts = filePath.split('/');
            
            // Erstelle alle Verzeichnispfade von der Wurzel bis zum Elternverzeichnis
            for (let i = 1; i < pathParts.length; i++) {
                const dirPath = pathParts.slice(0, i).join('/');
                if (dirPath) {
                    directories.add(dirPath);
                }
            }
        });

        // Sortiere Verzeichnisse nach Tiefe (flache zuerst)
        const sortedDirectories = Array.from(directories).sort((a, b) => {
            return a.split('/').length - b.split('/').length;
        });

        logger.info(`📁 Erstelle ${sortedDirectories.length} Verzeichnisse...`);

        // Erstelle Verzeichnisse sequenziell
        for (const dirPath of sortedDirectories) {
            try {
                await this.ftpsClient.ensureDir(dirPath);
                logger.debug(`📁 Verzeichnis erstellt: ${dirPath}`);
            } catch (error) {
                logger.warning(`⚠️  Konnte Verzeichnis nicht erstellen: ${dirPath}`, {
                    error: error.message
                });
                // Weitermachen - vielleicht existiert es bereits
            }
        }

        logger.success(`✅ Verzeichnisstruktur vorbereitet (${sortedDirectories.length} Verzeichnisse)`);
    }

    /**
     * Lädt eine einzelne Datei hoch (verwendet bestehende FTPS-Verbindung)
     * @param {Object} webdavFile - WebDAV Datei-Information
     */
    async uploadFile(webdavFile) {
        try {
            // Datei vom WebDAV Server herunterladen
            logger.debug(`Lade WebDAV-Datei herunter: ${webdavFile.fullPath}`);
            const fileBuffer = await this.webdavClient.downloadFile(webdavFile.fullPath);
            
            // Datei auf FTPS Server hochladen (verwendet bestehende Verbindung)
            logger.debug(`Lade FTPS-Datei hoch: ${webdavFile.relativePath} (${fileBuffer.length} bytes)`);
            await this.ftpsClient.uploadFile(fileBuffer, webdavFile.relativePath);
            
            logger.debug(`Datei erfolgreich synchronisiert: ${webdavFile.relativePath}`, {
                size: webdavFile.size,
                lastmod: webdavFile.lastmod
            });
            
        } catch (error) {
            logger.failure(`Fehler beim Synchronisieren von ${webdavFile.relativePath}`, {
                error: error.message
            });
            throw error;
        }
    }

    /**
     * Löscht verwaiste Dateien auf dem FTPS Server
     * @param {Array} webdavFiles - Aktuelle WebDAV Dateien
     * @param {Array} ftpsFiles - Aktuelle FTPS Dateien
     */
    async deleteOrphanedFiles(webdavFiles, ftpsFiles) {
        logger.progress('Prüfe auf verwaiste Dateien...');
        
        // Erstelle Set der WebDAV Datei-Pfade
        const webdavPaths = new Set(webdavFiles.map(file => file.relativePath));
        
        // Finde Dateien die nur auf FTPS existieren
        const orphanedFiles = ftpsFiles.filter(ftpsFile => 
            !webdavPaths.has(ftpsFile.path)
        );
        
        if (orphanedFiles.length > 0) {
            logger.info(`${orphanedFiles.length} verwaiste Dateien gefunden`);
            
            for (const orphanedFile of orphanedFiles) {
                try {
                    await this.ftpsClient.deleteFile(orphanedFile.path);
                    this.stats.deletedFiles++;
                    logger.info(`Verwaiste Datei gelöscht: ${orphanedFile.path}`);
                } catch (error) {
                    this.stats.errors++;
                    logger.warning(`Konnte verwaiste Datei nicht löschen: ${orphanedFile.path}`, {
                        error: error.message
                    });
                }
            }
        } else {
            logger.info('Keine verwaisten Dateien gefunden');
        }
    }

    /**
     * Bereinigt leere Verzeichnisse auf dem FTPS Server
     */
    async cleanupEmptyDirectories() {
        logger.progress('Bereinige leere Verzeichnisse...');
        try {
            await this.ftpsClient.cleanupEmptyDirs();
        } catch (error) {
            logger.warning('Fehler beim Bereinigen leerer Verzeichnisse', { error: error.message });
        }
    }

    /**
     * Bereinigt temporäre Dateien
     */
    async cleanupTempFiles() {
        try {
            const tempDir = config.sync.tempDir;
            if (await fs.pathExists(tempDir)) {
                const files = await fs.readdir(tempDir);
                
                for (const file of files) {
                    const filePath = path.join(tempDir, file);
                    const stats = await fs.stat(filePath);
                    
                    // Lösche Dateien älter als 1 Stunde
                    if (Date.now() - stats.mtime.getTime() > 3600000) {
                        await fs.remove(filePath);
                        logger.debug(`Temporäre Datei gelöscht: ${file}`);
                    }
                }
            }
        } catch (error) {
            logger.debug('Fehler beim Bereinigen temporärer Dateien', { error: error.message });
        }
    }

    /**
     * Gibt aktuelle Statistiken zurück
     */
    getStats() {
        return { ...this.stats };
    }

    /**
     * Prüft ob eine Synchronisation läuft
     */
    isRunning() {
        return this.isRunning;
    }
}

module.exports = SyncEngine;
