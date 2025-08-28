import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb } from '@/lib/firebase-admin-init';
import { FieldValue } from 'firebase-admin/firestore';

async function logErrorToFirestore(errorMessage: string, webhookData: any) {
    try {
        const adminDb = getAdminDb();
        await adminDb.collection('webhook_errors').add({
            type: 'codepay_withdrawal',
            error: errorMessage,
            webhookData: webhookData,
            createdAt: FieldValue.serverTimestamp(),
            resolved: false,
        });
        console.log("Error logged to Firestore:", errorMessage);
    } catch (dbError) {
        console.error("Failed to log error to Firestore:", dbError);
    }
}

async function createLedgerEntry(
    transaction: FirebaseFirestore.Transaction,
    userId: string,
    type: 'WITHDRAWAL_COMPLETE' | 'WITHDRAWAL_REFUND',
    amount: number,
    description: string,
    refId: string
) {
    const adminDb = getAdminDb();
    const userRef = adminDb.collection('users').doc(userId);
    const userDoc = await transaction.get(userRef);
    if (!userDoc.exists) throw new Error(`User ${userId} not found for ledger entry.`);

    const userData = userDoc.data()!;
    const balanceBefore = userData.balance || 0;
    const balanceAfter = balanceBefore + amount;

    const ledgerRef = adminDb.collection('user_ledger').doc();
    transaction.set(ledgerRef, {
        userId,
        type,
        amount,
        description,
        balanceBefore,
        balanceAfter,
        refId,
        createdAt: FieldValue.serverTimestamp(),
    });

    if (type === 'WITHDRAWAL_REFUND') {
        transaction.update(userRef, { balance: balanceAfter });
    }
}

// Helper to get allowed IPs from settings
async function getAllowedIps(): Promise<string[]> {
    try {
        const adminDb = getAdminDb();
        const settingsDoc = await adminDb.collection('settings').doc('gateway').get();
        if (settingsDoc.exists) {
            const ips = settingsDoc.data()?.allowedIps;
            if (Array.isArray(ips)) {
                return ips.map(ip => ip.trim()).filter(Boolean);
            }
        }
        return [];
    } catch (error) {
        console.error("Error fetching allowed IPs:", error);
        return [];
    }
}

export async function POST(req: NextRequest) {
  let webhookData;
  try {
     // --- SECURITY CHECK: IP Whitelisting ---
    const allowedIps = await getAllowedIps();
    const requestIp = req.headers.get('x-forwarded-for') ?? req.headers.get('x-real-ip') ?? 'unknown';

    if (process.env.NODE_ENV === 'production' && allowedIps.length > 0 && requestIp && !allowedIps.includes(requestIp)) {
        console.warn(`CodePay Withdrawal Webhook blocked: IP ${requestIp} not in allowed list.`);
        return NextResponse.json({ status: 'error', message: 'Unauthorized IP' }, { status: 403 });
    }
    // --- END SECURITY CHECK ---

    webhookData = await req.json();
    console.log("CodePay Withdrawal Webhook received:", webhookData);

    // CodePay webhook structure for withdrawals
    const { status, externalId, data } = webhookData;

    if (!status || !externalId) {
      const errorMessage = 'CodePay Withdrawal Webhook ignored: Missing required data (status or externalId).';
      console.log(errorMessage, webhookData);
      return NextResponse.json({ status: 'ignored', message: errorMessage }, { status: 200 });
    }

    const adminDb = getAdminDb();
    const withdrawalRef = adminDb.collection('withdrawals').doc(externalId);

    await adminDb.runTransaction(async (transaction) => {
        const withdrawalSnap = await transaction.get(withdrawalRef);
        
        if (!withdrawalSnap.exists) {
            const errorMessage = `Webhook error: Withdrawal with identifier ${externalId} not found.`;
            await logErrorToFirestore(errorMessage, webhookData);
            throw new Error(errorMessage);
        }

        const withdrawalData = withdrawalSnap.data();
         if (!withdrawalData) {
            const errorMessage = `Webhook error: Withdrawal data is empty for ${externalId}.`;
            await logErrorToFirestore(errorMessage, webhookData);
            throw new Error(errorMessage);
        }
        
        if (withdrawalData.status === 'COMPLETED' || withdrawalData.status === 'FAILED' || withdrawalData.status === 'REJECTED') {
            console.log(`Webhook ignored: Withdrawal ${externalId} is already in a final state (${withdrawalData.status}).`);
            return;
        }

        let newStatus = withdrawalData.status;
        let requiresLedgerEntry = false;
        let ledgerType: 'WITHDRAWAL_COMPLETE' | 'WITHDRAWAL_REFUND' | null = null;
        let ledgerDescription = '';
        const updatePayload: any = {
            codepayStatus: status,
            updatedAt: FieldValue.serverTimestamp(),
            webhookData: FieldValue.arrayUnion(webhookData),
        };

        // CodePay status mapping
        if (status === 'COMPLETED' || status === 'SUCCESS') {
            newStatus = 'COMPLETED';
            requiresLedgerEntry = true;
            ledgerType = 'WITHDRAWAL_COMPLETE';
            ledgerDescription = `Saque para a chave PIX ${withdrawalData.pixKey} concluído via CodePay.`;
            updatePayload.completedAt = FieldValue.serverTimestamp();
        } else if (status === 'FAILED' || status === 'CANCELLED' || status === 'RETURNED' || status === 'ERROR') {
            newStatus = 'FAILED';
            requiresLedgerEntry = true;
            ledgerType = 'WITHDRAWAL_REFUND';
            ledgerDescription = `Estorno de saque para a chave PIX ${withdrawalData.pixKey} (Falha no CodePay).`;
        } else {
            console.log(`Webhook: Handling intermediate status ${status} for ${externalId}`);
            transaction.update(withdrawalRef, {
                codepayStatus: status, 
                webhookData: FieldValue.arrayUnion(webhookData),
            });
            return;
        }

        if (requiresLedgerEntry && ledgerType) {
             await createLedgerEntry(
                transaction,
                withdrawalData.userId,
                ledgerType,
                // Amount is positive for refund, 0 for completion as balance is already debited
                ledgerType === 'WITHDRAWAL_REFUND' ? withdrawalData.amount : 0, 
                ledgerDescription,
                externalId
            );
        }
        
        updatePayload.status = newStatus;
        transaction.update(withdrawalRef, updatePayload);

        console.log(`CodePay Withdrawal ${externalId} for user ${withdrawalData.userId} updated to ${newStatus}.`);
    });

    return NextResponse.json({ status: 'success' }, { status: 200 });

  } catch (error: any) {
    const errorMessage = error.message || 'Internal Server Error';
    console.error('Error processing CodePay withdrawal webhook:', errorMessage);
    
    if (webhookData === undefined) {
      try {
        const requestBody = await req.text();
        await logErrorToFirestore(errorMessage, { rawBody: requestBody });
      } catch (textError) {
        await logErrorToFirestore(errorMessage, { error: 'Failed to parse request body as JSON or text.'});
      }
    }
    
    return NextResponse.json({ status: 'error', message: errorMessage }, { status: 200 });
  }
}


