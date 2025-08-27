'use server';

import { getAdminDb } from './firebase-admin-init';

export interface GatewaySettings {
    publicKey?: string;
    secretKey?: string;
    allowedIps?: string[];
    codepayClientId?: string;
    codepayPassword?: string;
    defaultGateway?: 'cnpay' | 'codepay';
}

export async function getDefaultGateway(): Promise<'cnpay' | 'codepay'> {
    try {
        const adminDb = getAdminDb();
        const gatewayConfigRef = adminDb.collection("settings").doc("gateway");
        const gatewayConfigDoc = await gatewayConfigRef.get();
        
        if (gatewayConfigDoc.exists) {
            const data = gatewayConfigDoc.data() as GatewaySettings;
            return data.defaultGateway || 'cnpay';
        }
        
        return 'cnpay'; // Fallback padrão
    } catch (error) {
        console.error("Erro ao obter gateway padrão:", error);
        return 'cnpay'; // Fallback em caso de erro
    }
}

export async function getGatewaySettings(): Promise<GatewaySettings> {
    try {
        const adminDb = getAdminDb();
        const gatewayConfigRef = adminDb.collection("settings").doc("gateway");
        const gatewayConfigDoc = await gatewayConfigRef.get();
        
        if (gatewayConfigDoc.exists) {
            return gatewayConfigDoc.data() as GatewaySettings;
        }
        
        return {};
    } catch (error) {
        console.error("Erro ao obter configurações do gateway:", error);
        return {};
    }
}

export async function validateCodePayCredentials(): Promise<{ valid: boolean; error?: string }> {
    try {
        const settings = await getGatewaySettings();
        
        if (!settings.codepayClientId || !settings.codepayPassword) {
            return { 
                valid: false, 
                error: 'Credenciais do CodePay não configuradas' 
            };
        }
        
        return { valid: true };
    } catch (error: any) {
        return { 
            valid: false, 
            error: `Erro ao validar credenciais: ${error.message}` 
        };
    }
}
