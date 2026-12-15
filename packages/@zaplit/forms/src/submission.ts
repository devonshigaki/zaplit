'use client'

import { useState, useCallback } from "react";
import type { FormType } from './schemas';
export type { FormType } from './schemas';

export interface FormSubmissionData {
  [key: string]: unknown;
}

export interface SubmissionMetadata {
  url: string;
  userAgent?: string;
}

export interface FormSubmissionPayload {
  formType: FormType;
  data: FormSubmissionData;
  metadata: SubmissionMetadata;
}

export interface UseFormSubmissionReturn {
  submitForm: (payload: FormSubmissionPayload) => Promise<{ success: boolean; id?: string; error?: string }>;
  isSubmitting: boolean;
  error: string | null;
  resetError: () => void;
}

/**
 * Hook for submitting forms to the Sovereign relay webhook API
 * 
 * @returns Object with submit function, loading state, and error handling
 * 
 * @example
 * ```tsx
 * const { submitForm, isSubmitting, error } = useFormSubmission();
 * 
 * const handleSubmit = async () => {
 *   const result = await submitForm({
 *     formType: "consultation",
 *     data: { name, email, company },
 *     metadata: { url: window.location.href }
 *   });
 *   
 *   if (result.success) {
 *     // Show success message
 *   }
 * };
 * ```
 */
async function safeParseJsonObject(
  response: Response
): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await response.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export function useFormSubmission(): UseFormSubmissionReturn {
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submitForm = useCallback(async (
    payload: FormSubmissionPayload
  ): Promise<{ success: boolean; id?: string; error?: string }> => {
    setIsSubmitting(true);
    setError(null);

    try {
      const result = await submitFormDirect(payload);
      if (!result.success && result.error) {
        setError(result.error);
      }
      return result;
    } finally {
      setIsSubmitting(false);
    }
  }, []);

  const resetError = useCallback(() => {
    setError(null);
  }, []);

  return {
    submitForm,
    isSubmitting,
    error,
    resetError,
  };
}

/**
 * Direct form submission function (for use outside of React components)
 * 
 * @param payload - The form submission payload
 * @returns Promise with submission result
 */
export async function submitFormDirect(
  payload: FormSubmissionPayload
): Promise<{ success: boolean; id?: string; error?: string }> {
  try {
    const enrichedPayload: FormSubmissionPayload = {
      ...payload,
      metadata: {
        ...payload.metadata,
        url: payload.metadata.url || (typeof window !== "undefined" ? window.location.href : ""),
        userAgent: typeof window !== "undefined" ? navigator.userAgent : undefined,
      },
    };

    const response = await fetch("/api/submit-form", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(enrichedPayload),
    });

    const data = await safeParseJsonObject(response);

    if (!response.ok) {
      const errorMessage =
        (typeof data?.error === "string" && data.error) ||
        `Failed to submit form (${response.status})`;
      return { success: false, error: errorMessage };
    }

    if (!data) {
      return { success: false, error: "Invalid server response" };
    }

    const nested = data.data as Record<string, unknown> | undefined;
    const resolvedId = typeof nested?.id === "string"
      ? nested.id
      : typeof data.id === "string"
      ? data.id
      : undefined;
    if (typeof window !== "undefined") {
      const ph = (window as Window & {
        posthog?: { capture?: (event: string, properties?: Record<string, unknown>) => void };
      }).posthog;
      const conversionEvent =
        payload.formType === "newsletter" ? "Newsletter Signup" : "Contact Form Submitted";
      ph?.capture?.(conversionEvent, { form_type: payload.formType });
    }
    return { success: true, id: resolvedId };
  } catch (err) {
    return { 
      success: false, 
      error: err instanceof Error ? err.message : "An unexpected error occurred" 
    };
  }
}
