import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Offer } from '@billme/desktop-core/types';
import { ipc } from '../runtime-api';

const offersKey = ['offers'] as const;

export const useOffersQuery = () => {
  return useQuery({
    queryKey: offersKey,
    queryFn: () => ipc.offers.list(),
  });
};

export const useUpsertOfferMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: { offer: Offer; reason: string }) =>
      ipc.offers.upsert({ offer: vars.offer, reason: vars.reason }),
    onSuccess: (updated) => {
      queryClient.setQueryData(offersKey, (prev) => {
        const prevList = Array.isArray(prev) ? prev : [];
        const without = prevList.filter((i) => i.id !== updated.id);
        return [updated, ...without];
      });
    },
  });
};

export const useSetOfferStatusMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: { id: string; status: 'open' | 'accepted' | 'declined' | 'cancelled'; reason: string }) =>
      ipc.offers.setStatus(vars),
    onSuccess: (updated) => {
      queryClient.setQueryData(offersKey, (prev) =>
        (Array.isArray(prev) ? prev : []).map((offer) => (offer.id === updated.id ? updated : offer)));
    },
  });
};

export const useDeleteOfferMutation = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: { id: string; reason: string }) => ipc.offers.delete(vars),
    onSuccess: (_res, vars) => {
      queryClient.setQueryData(offersKey, (prev) => {
        const prevList = Array.isArray(prev) ? prev : [];
        return prevList.filter((i) => i.id !== vars.id);
      });
    },
  });
};
