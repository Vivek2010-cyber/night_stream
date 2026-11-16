declare module 'terabox-api' {
  export default class TeraBoxApp {
    constructor(authData?: string, authType?: string);
    params: Record<string, any>;
    TERABOX_DOMAIN: string;
    TERABOX_TIMEOUT: number;
    updateAppData(customPath?: string, retries?: number): Promise<any>;
    checkLogin(): Promise<any>;
    getHomeInfo(): Promise<any>;
    getRemoteDir(remoteDir: string, page?: number): Promise<any>;
    search(term: string, page?: number): Promise<any>;
    download(fsIds: number[]): Promise<any>;
    getStream(remotePath?: string, type?: string): Promise<any>;
    getFileMeta(remoteFileList: any[]): Promise<any>;
    getQuota(): Promise<any>;
    getCurrentUserInfo(): Promise<any>;
    filemanager(operation: string, params: Record<string, any>): Promise<any>;
    createDir(remoteDir: string): Promise<any>;
    getUploadHost(): Promise<any>;
    precreateFile(data: any): Promise<any>;
    uploadChunk(data: any, partseq: number, blob: any, reqHandler?: any, signal?: AbortSignal): Promise<any>;
    createFile(data: any): Promise<any>;
  }
}
