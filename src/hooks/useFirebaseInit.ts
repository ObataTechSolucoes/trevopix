'use client';

import { useState, useEffect } from 'react';
import { getFirebaseApp } from '@/lib/firebase';

export function useFirebaseInit() {
  const [isInitialized, setIsInitialized] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    try {
      const app = getFirebaseApp();
      if (app) {
        setIsInitialized(true);
        setError(null);
      }
    } catch (err: any) {
      console.error('Erro na inicialização do Firebase:', err);
      setError(err.message);
      setIsInitialized(false);
    }
  }, []);

  return { isInitialized, error };
}

