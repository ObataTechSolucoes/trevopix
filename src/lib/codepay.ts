'use server';

import { getAdminDb } from './firebase-admin-init';
import axios from 'axios';

// Função para gerar QR code em base64
async function generateQRCodeBase64(pixCode: string): Promise<string> {
    try {
        // Usar uma API gratuita para gerar QR code
        const qrApiUrl = `https://api.qrserver.com/v1/create-qr-code/?size=250x250&data=${encodeURIComponent(pixCode)}&format=png&margin=0`;
        
        console.log('Gerando QR code para:', pixCode.substring(0, 50) + '...');
        console.log('URL da API:', qrApiUrl);
        
        const response = await axios.get(qrApiUrl, {
            responseType: 'arraybuffer',
            timeout: 10000 // 10 segundos de timeout
        });
        
        // Converter para base64
        const buffer = Buffer.from(response.data);
        const base64 = buffer.toString('base64');
        
        console.log('QR code gerado com sucesso. Tamanho base64:', base64.length);
        
        return base64;
    } catch (error) {
        console.error('Erro ao gerar QR code:', error);
        // Fallback: retornar uma string vazia se falhar
        return '';
    }
}

interface CodePayCredentials {
    clientId: string;
    password: string;
}

interface CodePayAuthResponse {
    success: boolean;
    data?: {
        token: string;
    };
    errors?: string[];
}

interface CodePayPixResponse {
    success: boolean;
    data?: {
        pix: string;           // Código PIX completo
        value: number;         // Valor
        clientId: string;      // ID do cliente
        paymentId: string;     // ID do pagamento
        movId: string;         // ID do movimento
    };
    errors?: string[];
}



async function getCodePayCredentials(): Promise<CodePayCredentials> {
    try {
        const adminDb = getAdminDb();
        const gatewayConfigRef = adminDb.collection("settings").doc("gateway");
        const gatewayConfigDoc = await gatewayConfigRef.get();

        if (!gatewayConfigDoc.exists) {
            throw new Error("Configuração do gateway CodePay não encontrada no Firestore.");
        }
        
        const data = gatewayConfigDoc.data();
        if (!data) {
            throw new Error("Dados de configuração do gateway CodePay estão vazios.");
        }
        
        const { codepayClientId, codepayPassword } = data;

        if (!codepayClientId || !codepayPassword) {
            throw new Error("As credenciais do CodePay estão incompletas no Firestore.");
        }
        
        return { clientId: codepayClientId, password: codepayPassword };
    } catch (error) {
        console.error("Erro ao buscar credenciais do CodePay:", error);
        throw new Error("Não foi possível carregar as credenciais do gateway de pagamento CodePay.");
    }
}

async function authenticateCodePay(): Promise<string> {
    try {
        const { clientId, password } = await getCodePayCredentials();
        
        const authUrl = "https://production.codetech.technology/cli/client/authenticate";
        const authPayload = {
            clientId,
            password
        };
        
        const authHeaders = {
            'Content-Type': 'application/json',
            'Accept': '*/*'
        };

        const response = await axios.post<CodePayAuthResponse>(authUrl, authPayload, { headers: authHeaders });
        
        if (response.status !== 200) {
            throw new Error(`Erro na autenticação: ${response.status} ${response.statusText}`);
        }
        
        const authData = response.data;
        if (!authData.success || !authData.data?.token) {
            const errors = authData.errors?.join(', ') || 'Erro desconhecido na autenticação';
            throw new Error(`Falha na autenticação: ${errors}`);
        }
        
        return authData.data.token;
    } catch (error: any) {
        console.error("Erro na autenticação do CodePay:", error);
        throw new Error(`Falha na autenticação do CodePay: ${error.message}`);
    }
}

export async function createPix(payload: any): Promise<{ status: string; pix?: { code: string; base64: string }; transactionId?: string; errorDescription?: string; message?: string }> {
    try {
        console.log('CodePay: Iniciando geração de PIX com payload:', payload);
        
        // Autenticar e obter token
        const token = await authenticateCodePay();
        console.log('CodePay: Token obtido com sucesso');
        
        // Preparar payload para CodePay
        const codepayPayload = {
            expiration: 0, // 24h padrão
            value: payload.amount,
            externalId: payload.externalId || payload.identifier,
            notificationUrl: payload.notificationUrl // URL para notificações
        };
        
        console.log('CodePay: Payload preparado:', codepayPayload);
        
        const pixUrl = "https://production.codetech.technology/cli/payment/pix/generate-pix";
        const pixHeaders = {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json',
            'Accept': '*/*'
        };

        console.log('CodePay: Fazendo requisição para:', pixUrl);
        const response = await axios.post<CodePayPixResponse>(pixUrl, codepayPayload, { headers: pixHeaders });
        
        console.log('CodePay: Resposta recebida:', {
            status: response.status,
            data: response.data
        });
        
        if (response.status !== 201) {
            throw new Error(`Erro ao gerar PIX: ${response.status} ${response.statusText}`);
        }
        
        const pixData = response.data;
        if (!pixData.success || !pixData.data) {
            const errors = pixData.errors?.join(', ') || 'Erro desconhecido na geração do PIX';
            throw new Error(`Falha ao gerar PIX: ${errors}`);
        }
        
        console.log('CodePay: PIX gerado com sucesso:', pixData.data);
        
        // Gerar QR code em base64
        const qrCodeBase64 = await generateQRCodeBase64(pixData.data.pix);
        
        // Retornar no formato compatível com CN Pay
        return {
            status: 'OK',
            pix: {
                code: pixData.data.pix,           // Código PIX completo
                base64: qrCodeBase64              // QR code gerado em base64
            },
            transactionId: pixData.data.paymentId // Usar paymentId como transactionId
        };
        
    } catch (error: any) {
        console.error("Erro na geração do PIX CodePay:", error);
        console.error("CodePay: Stack trace:", error.stack);
        return {
            status: 'ERROR',
            message: `CodePay API error: ${error.message}`,
            errorDescription: error.message
        };
    }
}

export async function getTransaction(transactionIdentifier: string): Promise<any> {
    try {
        const token = await authenticateCodePay();
        
        const transactionUrl = `https://production.codetech.technology/cli/payment/pix/status/${transactionIdentifier}`;
        const headers = {
            'Authorization': `Bearer ${token}`,
            'Accept': '*/*'
        };

        const response = await axios.get(transactionUrl, { headers });
        
        if (response.status !== 200) {
            throw new Error(`Erro ao consultar transação: ${response.status} ${response.statusText}`);
        }
        
        return response.data;
        
    } catch (error: any) {
        console.error("Erro ao consultar transação CodePay:", error);
        return {
            status: 'ERROR',
            message: `CodePay API error: ${error.message}`,
            errorDescription: error.message
        };
    }
}

export async function createWithdrawal(payload: any): Promise<{ status: string; withdraw?: { id: string }; errorDescription?: string; message?: string }> {
    try {
        console.log('CodePay: Iniciando saque com payload:', payload);
        
        // Autenticar e obter token
        const token = await authenticateCodePay();
        console.log('CodePay: Token obtido com sucesso para saque');
        
        // Preparar payload para CodePay withdrawal (sem callbackUrl)
        const codepayWithdrawalPayload = {
            externalId: payload.externalId,
            pixKey: payload.pixKey,
            payment: {
                amount: payload.payment.amount
            }
        };
        
        console.log('CodePay: Payload de saque preparado:', codepayWithdrawalPayload);
        
        // Usar a URL correta para saques
        const withdrawalUrl = "https://production.codetech.technology/cli/payment/pix/pix-key";
        const withdrawalHeaders = {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json',
            'Accept': '*/*'
        };

        console.log('CodePay: Fazendo requisição de saque para:', withdrawalUrl);
        console.log('CodePay: Headers:', withdrawalHeaders);
        console.log('CodePay: Payload:', JSON.stringify(codepayWithdrawalPayload, null, 2));
        
        const response = await axios.post(withdrawalUrl, codepayWithdrawalPayload, { 
            headers: withdrawalHeaders,
            timeout: 30000 // 30 segundos de timeout
        });
        
        console.log('CodePay: Resposta de saque recebida:', {
            status: response.status,
            statusText: response.statusText,
            data: response.data,
            headers: response.headers
        });
        
        if (response.status !== 201) {
            throw new Error(`Erro ao processar saque: ${response.status} ${response.statusText}`);
        }
        
        const withdrawalData = response.data;
        if (!withdrawalData.success || !withdrawalData.data) {
            const errors = withdrawalData.errors?.join(', ') || 'Erro desconhecido no saque';
            throw new Error(`Falha ao processar saque: ${errors}`);
        }
        
        console.log('CodePay: Saque processado com sucesso:', withdrawalData.data);
        
        // Retornar no formato compatível com CN Pay
        return {
            status: 'OK',
            withdraw: {
                id: withdrawalData.data.externalId // Usar externalId como ID do saque
            }
        };
        
    } catch (error: any) {
        console.error("Erro no saque CodePay:", error);
        
        // Log detalhado do erro
        if (error.response) {
            console.error("CodePay: Detalhes da resposta de erro:", {
                status: error.response.status,
                statusText: error.response.statusText,
                data: error.response.data,
                headers: error.response.headers
            });
        }
        
        if (error.request) {
            console.error("CodePay: Requisição enviada mas sem resposta:", error.request);
        }
        
        console.error("CodePay: Stack trace:", error.stack);
        
        return {
            status: 'ERROR',
            message: `CodePay API error: ${error.message}`,
            errorDescription: error.message
        };
    }
}
